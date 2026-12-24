/** Start a fresh generation on the same port. It can't change the listener's address. */
export interface DaemonRestartRequest {
  kind: "runtime";
  port: number;
}
