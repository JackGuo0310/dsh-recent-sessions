/**
 * dsh-recent-sessions — host half.
 *
 * The feature is browser-only: the 「最近」 sidebar section and its 「最近会话」
 * settings page live in the client half at `./client`. This module exists so the
 * package is a loadable Loader row, which is what makes the client bundle
 * discoverable — `@deepseek-ai/dsh-client-modules` only serves
 * `/plugins/<id>/client.js` for packages that appear as active Loader entries and
 * declare `dsh.client`.
 *
 * The tunable preferences live in this row's `config` rather than in plugin
 * state, so a user's values survive a bundle upgrade: the profile's own patch
 * layer keeps the overrides while these shipped defaults move.
 *
 * `.volatile()` marks each field as the live, settings-backed kind, which is what
 * makes the Host project this row into the settings surface the Client's
 * `configForms.get('dsh-recent-sessions')` reads.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import z from '@deepseek-ai/schemastery';

/** Stable Cordis plugin name; matches the row id in cordis.patch.yml. */
export const name = 'dsh-recent-sessions';

/**
 * Services the Host half needs.
 *
 * These are declared at plugin level, not waited for through `ctx.inject`: every
 * shipped tool package registers from its own `apply`, and a registration made
 * inside a child fiber's callback does not reach the root registry the Agent
 * reads. The clipboard route still waits for `connection` on its own, because a
 * composition without a web client must keep the sidebar.
 */
export const inject = ['tools', 'sessionController', 'workspaceRegistry'];

/** Authenticated route the client half posts a file path to. */
const COPY_FILE_PATH = '/api/recent-sessions.copy-file';

/** Native PowerShell launcher used for the Windows file-drop clipboard write. */
const runPowerShell = promisify(execFile);

/** Shipped defaults and the accepted range of the user preferences. */
export const Config = z.object({
  /**
   * Whether the 「最近」 section is shown in the sidebar foot at all. On by
   * default; the client half reads it live, so switching it off hides the
   * section without a reload.
   */
  recentEnabled: z.boolean().default(true).volatile(),
  /** Rows shown before the first 「展开更多」 action. */
  defaultCount: z.number().step(1).min(1).max(50).default(10).volatile(),
  /** Additional rows rendered by every 「展开更多」 action. */
  expandStep: z.number().step(1).min(1).max(100).default(20).volatile(),
  /** Height of the list expressed in session rows; beyond it the list scrolls. */
  visibleRows: z.number().step(1).min(1).max(30).default(5).volatile(),
  /** Accepted ceiling of `defaultCount`. */
  maxCount: z.number().step(1).min(1).max(200).default(50).volatile(),
  /** Accepted ceiling of `visibleRows`. */
  maxRows: z.number().step(1).min(1).max(100).default(30).volatile(),
  /**
   * Desktop notification on a background Session finishing. Off by default: the
   * browser grants the permission only from a user gesture, so the settings page
   * asks for it while this switch is being turned on rather than on first load.
   */
  desktopNotify: z.boolean().default(false).volatile(),
  /**
   * Expose `workspace_create_session` so an agent can open a new Session in a
   * named Workspace. Off by default for the same reason.
   */
  toolsCreateSession: z.boolean().default(false).volatile(),
  /**
   * Expose `session_select_model` and its read-only companion
   * `session_list_models` so an agent can pick a model and switch one Session
   * to it before messaging. Off by default for the same reason.
   */
  toolsSelectModel: z.boolean().default(false).volatile(),
});

/**
 * Read the live Workspace list, matching one caller-supplied reference.
 *
 * A model names a Workspace the way a person would — a title, sometimes a path,
 * occasionally the raw id it saw in a listing — so all three are accepted, and
 * only an ambiguous or unknown reference fails.
 * @param {object} registry - the Workspace registry service.
 * @param {string} wanted - id, title, or absolute path supplied by the caller.
 * @returns {object} the matching Workspace record.
 * @throws {Error} when nothing matches, or a title prefix matches several.
 */
function resolveWorkspace(registry, wanted) {
  const value = wanted.trim();
  const workspaces = registry.list();
  if (workspaces.length === 0) throw new Error('No Workspace is registered on this Host.');

  const exactId = workspaces.find((workspace) => String(workspace.id) === value);
  if (exactId !== undefined) return exactId;

  const exactPath = workspaces.find((workspace) => workspace.path === value);
  if (exactPath !== undefined) return exactPath;

  const lower = value.toLowerCase();
  const exactTitle = workspaces.filter((workspace) => workspace.title.toLowerCase() === lower);
  if (exactTitle.length === 1) return exactTitle[0];
  if (exactTitle.length > 1) {
    throw new Error(`Workspace title "${value}" is ambiguous; pass the id or the path instead.`);
  }

  // A partial match is a convenience for a title the caller remembered loosely.
  // It stays a single-result rule: guessing between two Workspaces would put a
  // new Session in the wrong project.
  const partial = workspaces.filter((workspace) => (
    workspace.title.toLowerCase().includes(lower) || workspace.path.toLowerCase().includes(lower)
  ));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    const titles = partial.map((workspace) => `"${workspace.title}"`).join(', ');
    throw new Error(`Workspace reference "${value}" matches several (${titles}); pass the id or the path instead.`);
  }

  const known = workspaces.map((workspace) => `"${workspace.title}"`).join(', ');
  throw new Error(`No Workspace matches "${value}". Registered Workspaces: ${known}.`);
}

/**
 * Parse one `provider/model` route.
 *
 * A provider id never contains `/`, while a model id may (an aggregator route
 * such as `openrouter/anthropic/…`), so only the first slash separates them.
 * @param {string} raw - caller-supplied route text.
 * @returns {{provider: string, model: string}|undefined} parsed route, or undefined when malformed.
 */
function parseModelRoute(raw) {
  const value = raw.trim();
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) return undefined;
  const provider = value.slice(0, slash);
  const model = value.slice(slash + 1);
  if (provider.trim() === '' || model.trim() === '') return undefined;
  return { provider, model };
}

/** Text of an unknown thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Validate one requested model route without persisting a default.
 *
 * Mirrors what `sessionController.selectModel` verifies before recording a
 * selection — catalog membership plus exact capability resolution — but stops
 * short of calling it, because that method also calls
 * `agentDefaultModel.saveSelection()` in the background and thereby changes the
 * model every future Session starts on. The selection produced here is written
 * to one Session only, through that Agent's own `model.select()`.
 * @param {object} ctx - Host plugin context (reads the optional `llm` service).
 * @param {string} model - `provider/model` route.
 * @param {string|undefined} effort - optional reasoning effort id.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @returns {Promise<{provider: string, model: string, reasoningEffort?: string}>} normalized selection.
 */
async function resolveModelSelection(ctx, model, effort, signal) {
  const raw = typeof model === 'string' ? model.trim() : '';
  if (raw === '') throw new Error('model must be supplied as "provider/model".');
  const route = parseModelRoute(raw);
  if (route === undefined) throw new Error(`model "${raw}" must be given as "provider/model".`);
  const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined;
  if (llm === undefined) throw new Error('This Host serves no llm service, so the model cannot be validated.');
  const selected = {
    provider: route.provider,
    model: route.model,
    ...typeof effort === 'string' && effort.trim() !== '' ? { reasoningEffort: effort.trim() } : {},
  };
  let listed = false;
  try {
    listed = await llm.isModelInCatalog(selected.provider, selected.model);
  } catch (error) {
    throw new Error(`model "${raw}" cannot be checked right now: ${messageOf(error)}`);
  }
  if (listed !== true) {
    let hint = '';
    try {
      const known = typeof llm.listProviders === 'function' ? llm.listProviders() : [];
      if (known.some((provider) => provider.id === selected.provider)) {
        const models = typeof llm.listModels === 'function' ? await llm.listModels(selected.provider) : [];
        if (models.length > 0) hint = `. Models offered by "${selected.provider}": ${models.map((item) => item.id).join(', ')}`;
      } else {
        const ids = known.map((provider) => provider.id).join(', ');
        hint = `. Registered providers: ${ids === '' ? '(none)' : ids}`;
      }
    } catch {
      // A catalog listing is only a hint for the retry; keep the core refusal.
    }
    throw new Error(`model "${raw}" is not offered by provider "${selected.provider}"${hint}.`);
  }
  try {
    await llm.resolveCallConfig(selected, signal);
  } catch (error) {
    const suffix = selected.reasoningEffort === undefined ? '' : ` with reasoning effort "${selected.reasoningEffort}"`;
    throw new Error(`model "${raw}" cannot be used${suffix}: ${messageOf(error)}`);
  }
  return selected;
}

/**
 * Put one Host file on the Host's system clipboard as a file drop list, so the
 * user can paste the file itself (Explorer, mail, chat) rather than its text.
 *
 * The browser cannot write files to the OS clipboard, so the client half posts
 * the path to this authenticated route and Windows PowerShell's `Set-Clipboard
 * -LiteralPath` performs the native write. The request only ever names an
 * existing regular file: the handler stats it, resolves symlinks, and hands the
 * canonical path to PowerShell as one quoted argument (no shell interpolation).
 * @param {Request} request - authenticated POST whose JSON body carries `path`.
 * @returns {Promise<Response>} the outcome the client reports.
 */
async function copyFileToClipboard(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return new Response('Invalid JSON body.', { status: 400 });
  }
  const raw = typeof body?.path === 'string' ? body.path.trim() : '';
  if (raw === '' || !isAbsolute(raw)) {
    return new Response('An absolute file path is required.', { status: 400 });
  }
  let info;
  try {
    info = await stat(raw);
  } catch {
    return new Response('File not found.', { status: 404 });
  }
  if (!info.isFile()) {
    return new Response('The path is not a regular file.', { status: 400 });
  }
  if (process.platform !== 'win32') {
    return new Response('Copying files is only supported on a Windows Host.', { status: 501 });
  }
  try {
    const canonical = await realpath(raw);
    const escaped = canonical.replace(/'/g, "''");
    await runPowerShell('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Set-Clipboard -LiteralPath '${escaped}'`,
    ], { windowsHide: true, timeout: 15_000 });
  } catch {
    return new Response('The Host could not copy the file.', { status: 500 });
  }
  return Response.json({ copied: true });
}

/**
 * Read one config field, unwrapping a volatile reference.
 *
 * A `.volatile()` field does not hold its value directly: the loader hands it
 * over as a frozen reference whose `get()` returns the live value, and comparing
 * that reference to `true` is always false. Every read of a switch goes through
 * here for that reason.
 * @param {object} source - a config object.
 * @param {string} key - field name.
 * @returns {*} the field's current value.
 */
function fieldOf(source, key) {
  const raw = source?.[key];
  if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') return raw.get();
  return raw;
}

/**
 * Register the optional Session tools this plugin can contribute.
 *
 * Both are registered from the plugin's own context and kept in line with the
 * config by a listener: DSH 0.3 removed the step-time `{ when }` condition, so
 * a switch now disposes the registration instead of merely hiding it. The
 * Config fields are `.volatile()`, which Cordis updates in place, so the object
 * read here carries the current values.
 * @param {object} ctx - the plugin context (carries `tools`, `sessionController`, `workspaceRegistry`).
 * @param {object} config - the config this activation received.
 */
function registerTools(ctx, config) {
  /**
   * The current config, preferring the fiber's effective value over the object
   * this activation was handed, so a volatile write made after activation is
   * visible to a later model step.
   *
   * A `.volatile()` field does not hold its value directly: the loader hands it
   * over as a frozen reference whose `get()` returns the live value. Comparing
   * the reference to `true` is therefore always false, which is why every switch
   * must be read through this unwrapping.
   * @returns {object} live plugin config.
   */
  // `effectiveConfig` can be an empty object before the first volatile write
  // publishes, so an object with no keys falls back to what activation received.
  // A volatile-only write keeps this object and mutates its reference values in
  // place (`updateVolatile`), so `fieldOf` reads the new switch state here.
  const live = () => {
    const current = ctx.fiber?.effectiveConfig;
    if (current !== undefined && current !== null && Object.keys(current).length > 0) return current;
    return config ?? {};
  };
  const tools = ctx.tools;
  const controller = ctx.sessionController;
  const registry = ctx.workspaceRegistry;

  /**
   * Open a new Session in a named Workspace, optionally delivering its first
   * message so the work starts without a second tool call, and optionally on a
   * model the caller names instead of the deployment default.
   */
  const createTool = {
    name: 'workspace_create_session',
    description: 'Create a new session in a Workspace. Pass the workspace id, its title, or its directory path. Optionally choose its model as "provider/model", and optionally deliver the first message so the new session starts working immediately.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workspace: {
          type: 'string',
          description: 'Workspace to create the session in: its id, its title, or its absolute directory path.',
        },
        message: {
          type: 'string',
          description: 'Optional first message delivered to the new session.',
        },
        agent_preset: {
          type: 'string',
          description: 'Optional agent preset id for the new session; the configured default when omitted.',
        },
        model: {
          type: 'string',
          description: 'Optional model for the new session as "provider/model" (for example "opencode-go/deepseek-v4.1-flash"). Omit to use the deployment default.',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Optional reasoning effort id for the chosen model; omit to use the adapter default. Requires model.',
        },
      },
      required: ['workspace'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string' },
          workspace_id: { type: 'string' },
          workspace_title: { type: 'string' },
          cwd: { type: 'string' },
          delivered: { type: 'boolean' },
          model: { type: 'string' },
          reasoning_effort: { type: 'string' },
        },
        required: ['session_id', 'workspace_id', 'workspace_title'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const wanted = typeof args.workspace === 'string' ? args.workspace : '';
      if (wanted.trim() === '') throw new Error('workspace must name a Workspace id, title, or path.');
      const wantsModel = typeof args.model === 'string' && args.model.trim() !== '';
      const hasEffort = typeof args.reasoning_effort === 'string' && args.reasoning_effort.trim() !== '';
      if (!wantsModel && hasEffort) throw new Error('reasoning_effort requires model.');
      const workspace = resolveWorkspace(registry, wanted);
      // Validate before creating anything: a bad route must leave no empty
      // Session behind, so the model is checked while the request still has no
      // side effects.
      const selection = wantsModel
        ? await resolveModelSelection(ctx, args.model, args.reasoning_effort, exec.signal)
        : undefined;
      const created = await controller.create({
        workspaceId: workspace.id,
        ...typeof args.agent_preset === 'string' && args.agent_preset.trim() !== ''
          ? { agentPreset: args.agent_preset.trim() }
          : {},
      });
      if (selection !== undefined) {
        exec.signal?.throwIfAborted();
        const found = await controller.resolveAgent(created.sessionId);
        if ('error' in found) {
          throw new Error(`session "${String(created.sessionId)}" was created but its model could not be set: ${String(found.error?.code ?? found.error)}`);
        }
        found.agent.model.select(selection);
      }
      const text = typeof args.message === 'string' ? args.message : '';
      let delivered = false;
      if (text.trim() !== '') {
        exec.signal?.throwIfAborted();
        await controller.prompt({
          requestId: randomUUID(),
          sessionId: created.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, exec.signal);
        delivered = true;
      }
      return {
        session_id: String(created.sessionId),
        workspace_id: String(workspace.id),
        workspace_title: workspace.title,
        cwd: workspace.path,
        delivered,
        ...selection === undefined
          ? {}
          : {
            model: `${selection.provider}/${selection.model}`,
            ...selection.reasoningEffort === undefined ? {} : { reasoning_effort: String(selection.reasoningEffort) },
          },
      };
    },
  };

  /**
   * Switch one existing ordinary Session to another model.
   *
   * The write goes through the Agent's own `model.select()`, never through
   * `sessionController.selectModel()`: that entry point also calls
   * `agentDefaultModel.saveSelection()` in the background, which would change
   * the shared default every later new Session starts from. The choice recorded
   * here belongs to this Session's own log and nothing else.
   */
  const selectTool = {
    name: 'session_select_model',
    description: 'Switch one existing session to another model before sending it work (for example right before session_send_message). Give the model as "provider/model". Only that session changes; the saved default model for new sessions is not touched. Optionally set a reasoning effort.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session_id: {
          type: 'string',
          description: 'The target session ID.',
        },
        model: {
          type: 'string',
          description: 'Model to use as "provider/model" (for example "opencode-go/deepseek-v4.1-flash").',
        },
        reasoning_effort: {
          type: 'string',
          description: 'Optional reasoning effort id for this model; omit to use the adapter default.',
        },
      },
      required: ['session_id', 'model'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string' },
          model: { type: 'string' },
          reasoning_effort: { type: 'string' },
          previous_model: { type: 'string' },
        },
        required: ['session_id', 'model'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
      if (sessionId === '') throw new Error('session_id must be a session identity.');
      if (registry.archivedSessionIds.includes(sessionId)) {
        throw new Error(`session "${sessionId}" is archived; unarchive it before selecting a model.`);
      }
      const selection = await resolveModelSelection(ctx, args.model, args.reasoning_effort, exec.signal);
      const found = await controller.resolveAgent(sessionId);
      if ('error' in found) {
        const code = found.error?.code;
        if (code === 'session/agent-busy') {
          throw new Error(`session "${sessionId}" belongs to subagent routing and is not selectable.`);
        }
        throw new Error(`session "${sessionId}" is not available: ${String(code ?? found.error)}`);
      }
      exec.signal?.throwIfAborted();
      // Re-check: the target can be archived while the cold restore runs.
      if (registry.archivedSessionIds.includes(sessionId)) {
        throw new Error(`session "${sessionId}" is archived; unarchive it before selecting a model.`);
      }
      const agent = found.agent;
      const previous = agent.model.current();
      agent.model.select(selection);
      return {
        session_id: sessionId,
        model: `${selection.provider}/${selection.model}`,
        ...selection.reasoningEffort === undefined ? {} : { reasoning_effort: String(selection.reasoningEffort) },
        ...previous === undefined ? {} : { previous_model: `${previous.provider}/${previous.model}` },
      };
    },
  };

  /**
   * List the models an agent can pass to `session_select_model` or
   * `workspace_create_session`.
   *
   * Without it the calling model has no catalog to choose from and can only
   * reuse its own route or repeat a name someone told it. The shape follows the
   * shipped `list_subagent_models`: no arguments lists registered providers, a
   * provider lists its models, and a provider plus model reports the reasoning
   * effort ids accepted for `reasoning_effort`.
   */
  const listTool = {
    name: 'session_list_models',
    description: 'List the models available to session_select_model and workspace_create_session. No arguments: registered providers. `provider`: that provider\'s models as "provider/model". `provider` and `model`: that model\'s reasoning efforts (ids accepted by reasoning_effort).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        provider: {
          type: 'string',
          description: 'Provider id from the no-argument listing.',
        },
        model: {
          type: 'string',
          description: 'Exact model id; requires provider.',
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined;
      if (llm === undefined) throw new Error('This Host serves no llm service, so models cannot be listed.');
      const providerWanted = typeof args.provider === 'string' ? args.provider.trim() : '';
      const modelWanted = typeof args.model === 'string' ? args.model.trim() : '';
      if (modelWanted !== '' && providerWanted === '') throw new Error('model requires provider.');
      const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : [];
      if (providerWanted === '') {
        return providers.length === 0
          ? '(no LLM providers)'
          : providers.map((provider) => `${provider.id} — ${provider.name}`).join('\n');
      }
      const provider = providers.find((item) => item.id === providerWanted);
      if (provider === undefined) {
        const ids = providers.map((item) => item.id).join(', ');
        throw new Error(`provider "${providerWanted}" is not registered. Registered providers: ${ids === '' ? '(none)' : ids}.`);
      }
      exec.signal?.throwIfAborted();
      if (modelWanted === '') {
        const models = await llm.listModels(provider.id);
        return models.length === 0
          ? `(no advertised models for ${provider.id})`
          : models.map((model) => `${provider.id}/${model.id} — ${model.name}${model.description === undefined ? '' : `: ${model.description}`}`).join('\n');
      }
      const info = await llm.resolveModelInfo(provider.id, modelWanted, exec.signal);
      const efforts = info.reasoning?.efforts ?? [];
      const lines = [`${provider.id}/${info.id} — ${info.name}`];
      if (info.description !== undefined) lines.push(info.description);
      lines.push(efforts.length === 0
        ? '(no advertised reasoning efforts)'
        : `Reasoning efforts:\n${efforts.map((effort) => `${effort.id}${info.reasoning?.defaultEffort === effort.id ? ' (default)' : ''} — ${effort.name}${effort.description === undefined ? '' : `: ${effort.description}`}`).join('\n')}`);
      return lines.join('\n');
    },
  };

  /**
   * Each tool belongs to one switch; `toolsSelectModel` turns on both the
   * switching tool and the read-only catalog listing that makes a choice
   * possible. `session_send_message` is deliberately absent: the shipped
   * `@deepseek-ai/dsh-tool-session-control` row already provides it, with
   * sender attribution this path cannot reproduce, so the profile enables that
   * row instead of carrying a second copy here.
   */
  const flagFor = new Map([
    [createTool.name, 'toolsCreateSession'],
    [selectTool.name, 'toolsSelectModel'],
    [listTool.name, 'toolsSelectModel'],
  ]);

  /** The definitions by name. */
  const definitions = new Map([
    [createTool.name, createTool],
    [selectTool.name, selectTool],
    [listTool.name, listTool],
  ]);

  /** Live registrations, so a switch can dispose exactly what it started. */
  const registered = new Map();

  /**
   * Bring the registrations in line with the config.
   *
   * A name is registered only while its switch is on. `register()` is the call
   * that notifies the root, which is why the gate lives here instead of in a
   * step-time condition — 0.3 removed those. A duplicate name (the shipped
   * `tool-session-control` row owns `session_send_message` when enabled) or any
   * other refusal must not take the whole plugin down, so it only warns.
   */
  const sync = () => {
    const config_ = live();
    for (const [name, definition] of definitions) {
      const wanted = fieldOf(config_, flagFor.get(name)) === true;
      const live_ = registered.get(name);
      if (wanted === (live_ !== undefined)) continue;
      if (wanted) {
        try {
          registered.set(name, tools.register(definition));
        } catch (error) {
          console.warn(`dsh-recent-sessions: tool "${name}" not registered:`, error);
        }
      } else {
        live_();
        registered.delete(name);
      }
    }
  };

  // A settings write that touches only `.volatile()` fields never reaches the
  // fiber's `internal/update` waterfall: `Entry.update` detects the
  // volatile-only change, `_commitVolatile()` updates the existing reference
  // objects in place, and the loader then emits `loader/volatile-update` on
  // this fiber's context. That event is the only signal those switches write
  // back — without listening for it the page can save `toolsSelectModel: true`
  // while the tools stay unregistered until the next restart.
  //
  // A change that also touches an ordinary config value goes through the
  // normal update path and restarts this fiber instead, so `apply` runs again
  // and the `sync()` below re-reads everything; no `internal/update` listener
  // is needed. (And on Cordis 4.2.1 its arguments are `(config, next)`, not
  // `(fiber, config, next)`, while `ctx.fiber.effectiveConfig` still holds
  // the pre-update object inside that waterfall — reading it there would be
  // wrong for either reason.)
  ctx.on('loader/volatile-update', () => { sync(); });

  // Fibre teardown disposes the registrations with the context; clearing the
  // map keeps a later sync from calling a stale disposer.
  ctx.effect(() => () => { registered.clear(); }, 'dsh-recent-sessions: tools');

  sync();
}

/**
 * Mount the host half.
 *
 * The sidebar, settings page and file menu all live in the Client half. This
 * half contributes the authenticated clipboard route used by the file menu's
 * 「复制文件」 entry, plus the optional Session tools the settings page can
 * switch on (`workspace_create_session`, `session_select_model`). Every surface
 * waits for the services it needs, so a composition without them mounts this
 * plugin without that surface.
 * @param {object} ctx - Cordis host context.
 * @param {object} config - the resolved plugin config.
 */
export function apply(ctx, config) {
  registerTools(ctx, config);

  ctx.inject(['connection'], (scope) => {
    try {
      scope.connection.fetch.register({
        path: COPY_FILE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: (request) => copyFileToClipboard(request),
      });
    } catch (error) {
      // A composition whose Connection service serves routes differently must not
      // take the whole plugin down: the Client half still runs the sidebar, the
      // settings page and every other menu entry, and only 「复制文件」 reports a
      // failure when clicked.
      console.warn('dsh-recent-sessions: clipboard route not registered:', error);
    }
  });
}

/** Shipped defaults mirrored for the browser half's offline fallback. */
export const DEFAULT_CONFIG = Object.freeze({
  recentEnabled: true,
  defaultCount: 10,
  expandStep: 20,
  visibleRows: 5,
  maxCount: 50,
  maxRows: 30,
  desktopNotify: false,
  toolsCreateSession: false,
  toolsSelectModel: false,
});
