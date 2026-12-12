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
   * Expose `session_send_message` so an agent can hand work or findings to
   * another ordinary Session. Off by default: it lets one Session start work in
   * another, which a deployment has to opt into.
   */
  toolsSessionMessage: z.boolean().default(false).volatile(),
  /**
   * Expose `workspace_create_session` so an agent can open a new Session in a
   * named Workspace. Off by default for the same reason.
   */
  toolsCreateSession: z.boolean().default(false).volatile(),
});

/** Message one tool result carries when the caller has no Agent. */
const NO_CALLER = 'This tool must be called by an agent.';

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
 * Register the two optional Session tools this plugin can contribute.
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
  const live = () => ctx.fiber?.effectiveConfig ?? config ?? {};
  const tools = ctx.tools;
  const controller = ctx.sessionController;
  const registry = ctx.workspaceRegistry;

  /**
   * Deliver one steering message to another Session's inbox.
   *
   * This mirrors the shipped `session_send_message` behavior: the recipient
   * reads it at its next input boundary when running, or starts a turn when
   * idle; acceptance is the receipt, not a reply.
   */
  const sendTool = {
    name: 'session_send_message',
    description: 'Send a message to an independent session. Use this tool only when the user explicitly asks you to send a message to another session.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        session_id: { type: 'string', description: 'The target session ID.' },
        message: { type: 'string', description: 'Nonblank message to deliver.' },
      },
      required: ['session_id', 'message'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { message_id: { type: 'string' } },
        required: ['message_id'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const caller = exec.agent;
      if (caller === undefined) throw new Error(NO_CALLER);
      const message = typeof args.message === 'string' ? args.message : '';
      if (message.trim() === '') throw new Error('message must contain non-whitespace text.');
      const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : '';
      if (sessionId === '') throw new Error('session_id must be a session identity.');
      if (sessionId === caller.id) {
        throw new Error('session_send_message requires another session.');
      }
      if (registry.archivedSessionIds.includes(sessionId)) {
        throw new Error(`session "${sessionId}" is archived; unarchive it before sending a message.`);
      }
      const found = await controller.resolveAgent(sessionId);
      if ('error' in found) {
        const code = found.error?.code;
        if (code === 'session/agent-busy') {
          throw new Error(`session "${sessionId}" belongs to subagent routing and is not messageable.`);
        }
        throw new Error(`session "${sessionId}" is not available: ${String(code ?? found.error)}`);
      }
      exec.signal?.throwIfAborted();
      // Re-check: the target can be archived while the cold restore runs.
      if (registry.archivedSessionIds.includes(sessionId)) {
        throw new Error(`session "${sessionId}" is archived; unarchive it before sending a message.`);
      }
      const requestId = randomUUID();
      await controller.prompt({
        requestId,
        sessionId,
        mode: 'steer',
        // The sender is named in the text because this path carries no
        // relay-source attribution of its own.
        content: [{ type: 'text', text: `Session ${caller.id} sent a message: ` }, { type: 'text', text: message }],
      }, exec.signal);
      return { message_id: requestId };
    },
  };

  /**
   * Open a new Session in a named Workspace, optionally delivering its first
   * message so the work starts without a second tool call.
   */
  const createTool = {
    name: 'workspace_create_session',
    description: 'Create a new session in a Workspace. Pass the workspace id, its title, or its directory path. Optionally deliver the first message so the new session starts working immediately.',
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
        },
        required: ['session_id', 'workspace_id', 'workspace_title'],
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const wanted = typeof args.workspace === 'string' ? args.workspace : '';
      if (wanted.trim() === '') throw new Error('workspace must name a Workspace id, title, or path.');
      const workspace = resolveWorkspace(registry, wanted);
      const created = await controller.create({
        workspaceId: workspace.id,
        ...typeof args.agent_preset === 'string' && args.agent_preset.trim() !== ''
          ? { agentPreset: args.agent_preset.trim() }
          : {},
      });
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
      };
    },
  };

  /** Each switch owns exactly one tool. */
  const flagFor = new Map([
    [sendTool.name, 'toolsSessionMessage'],
    [createTool.name, 'toolsCreateSession'],
  ]);

  /** The definitions by name. */
  const definitions = new Map([
    [sendTool.name, sendTool],
    [createTool.name, createTool],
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
          console.log(`[recent-sessions] registered ${name}`);
        } catch (error) {
          console.warn(`dsh-recent-sessions: tool "${name}" not registered:`, error);
        }
      } else {
        live_();
        registered.delete(name);
        console.log(`[recent-sessions] unregistered ${name}`);
      }
    }
  };

  // Every settings write lands as a config update on this fiber, so re-syncing
  // from that event is what makes a flip take effect without a reload. The chain
  // continues untouched: this listener only observes.
  ctx.on('internal/update', (_fiber, _config, next) => {
    // A waterfall listener must forward to `next()`; the argument is optional in
    // some compositions, so an absent chain simply syncs and returns.
    if (typeof next !== 'function') {
      sync();
      return undefined;
    }
    const result = next();
    if (result === undefined) {
      sync();
      return undefined;
    }
    return Promise.resolve(result).then((value) => {
      sync();
      return value;
    }, (reason) => {
      // A failed update leaves the previous registrations in place; rethrowing
      // keeps the failure visible to whoever wrote the config.
      throw reason;
    });
  });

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
 * 「复制文件」 entry, plus the two optional Session tools the settings page can
 * switch on. Every surface waits for the services it needs, so a composition
 * without them mounts this plugin without that surface.
 * @param {object} ctx - Cordis host context.
 * @param {object} config - the resolved plugin config.
 */
export function apply(ctx, config) {
  // TEMPORARY DIAGNOSTIC: proves whether `apply` runs and what the toggle
  // values look like at activation. Removed once the registration path is
  // confirmed against a real start.
  console.log('[recent-sessions] apply', JSON.stringify({
    tools: typeof ctx.tools,
    sessionController: typeof ctx.sessionController,
    workspaceRegistry: typeof ctx.workspaceRegistry,
    toolsSessionMessage: fieldOf(config, 'toolsSessionMessage'),
    toolsCreateSession: fieldOf(config, 'toolsCreateSession'),
    rawType: typeof config?.toolsSessionMessage,
  }));
  try {
    registerTools(ctx, config);
  } catch (error) {
    console.error('[recent-sessions] registerTools threw:', error);
  }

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
  toolsSessionMessage: false,
  toolsCreateSession: false,
});
