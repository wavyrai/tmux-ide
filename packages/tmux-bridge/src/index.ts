export { TmuxError } from "./errors.ts";
export { separatesCommands, tmuxArguments, tmuxTextArgument } from "./literal-argument.ts";
export {
  runTmux,
  runTmuxJoined,
  configureTmuxClientResolver,
  runTmuxBinary,
  runTmuxBinaryAsync,
  classifyTmuxError,
  sanitizeTmuxClientEnvironment,
  _setExecutor,
  _setSpawner,
  _getSpawner,
} from "./runner.ts";
export {
  askTmux,
  changeTmux,
  openTmux,
  readTmux,
  readTmuxAsync,
  type TmuxAnswer,
  type TmuxServer,
} from "./start.ts";
export type { RefusalProbe } from "./refused-socket.ts";
export {
  attachSession,
  createDetachedSession,
  getSessionCwd,
  getSessionState,
  getSessionVariable,
  hasSession,
  killSession,
  runSessionCommand,
  setSessionEnvironment,
  setSessionVariable,
} from "./sessions.ts";
export {
  capturePane,
  captureRecent,
  getPaneCurrentCommand,
  listPanes,
  selectPane,
  sendKeys,
  sendLiteral,
  setPaneOption,
  setPaneTitle,
  setWindowOption,
  splitPane,
  type CapturePaneOptions,
  type SendKeysOptions,
  type TmuxPaneInfo,
} from "./panes.ts";
export { isProcessAlive, startSessionMonitor, stopSessionMonitor } from "./monitor.ts";
export { resolveTarget, type ResolvedPane, type TmuxPaneTarget } from "./targeting.ts";
