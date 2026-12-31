# src/server/

The WebSocket upgrades of the canonical daemon.

`lib/daemon-embed.ts` attaches these to the daemon that `tmux-ide --headless`
starts. It also handles `/ws/events` itself.

| File                                 | Path                                              | Carries                                               |
| ------------------------------------ | ------------------------------------------------- | ----------------------------------------------------- |
| `pane-stream-upgrade.ts`             | `/v2/terminal/pane-streams/redeem`, or per server | Terminal output and input (the Mac app)               |
| `terminal-attachment-upgrade.ts`     | `/v1/terminal/attachments/redeem`                 | One attached tmux client                              |
| `native-surface-provider-upgrade.ts` | `/v1/terminal/native-surface-provider`            | Programs that draw native surfaces in a pane          |
| `remote-bridge-upgrade.ts`           | `/api/v2/bridge`                                  | Copy from a remote machine                            |
| `port-forward-upgrade.ts`            | `/api/v2/port?port=N`                             | One connection to a forwarded port                    |
| `chat-lane-upgrade.ts`               | `/api/v2/chat`                                    | Chat panes (`chat-lane-snapshot.ts` builds its state) |

`websocket-heartbeat.ts` pings sockets and closes the ones that stop answering.

A path that no route claims gets 404, or 403 for a paired device
(`answerUnclaimedUpgrades`). The native surface route exists on macOS only.

The pane-stream upgrade reads two optional headers, and repeats each in the 101
answer when it takes effect:

- `X-Tmux-Ide-Redeem` carries the redeem frame, which saves a round trip. The
  answer is `accepted`.
- `X-Tmux-Ide-Compression: deflate-v1` asks for compressed data messages. The app
  sends it only over SSH.

"Pane streams" in `ARCHITECTURE.md` describes the protocol. The wire schemas are
in `packages/contracts/src/pane-stream.ts`.
