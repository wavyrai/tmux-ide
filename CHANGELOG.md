# Changelog

All notable changes to this project will be documented in this file.

## 2.9.40

App and CLI:

- When the computer is very busy, the daemon no longer takes an answer of tmux that came too late for an empty one (#1198). After a short freeze, the list of panes could look empty, and the daemon then closed every chat. The same holds for late answers of `ps`, `lsof` and `git`: a chat could take a pane with a paused editor in it, and a second tmux server could start beside the first.
- A chat no longer takes a pane, and `tmux-ide restore` no longer ends a session, in which a loop of short commands runs (#1198). Between two rounds such a shell looks as if it waits at its prompt.
- When macOS doesn't say in time which program has the socket of tmux, no new server is started, also when the socket file is gone (#1198). The message names the command that says what to do.
- When the system can't start tmux, the message says why, such as a file for another processor (#1198).
- The background service recognizes your tmux server when the path of its socket has an accent, such as `/tmp/wörk/tmux.sock`, and the service runs without a UTF-8 locale. Until now it called that server offline. It also notices when such a server is replaced; that failed in every locale.
- When tmux doesn't say its version, `tmux-ide doctor` names the program and gives the reason in plain words, not `spawnSync … ETIMEDOUT` (#1198). A tmux that doesn't react to the request to stop no longer holds up doctor, the start of the background service or `servers upgrade` at that question.
- On macOS, a command takes the tmux on your PATH also while the server is too busy to answer (#1198). It took that server for a dead one, and used the tmux that comes with tmux-ide.
- Making a new session or opening a folder no longer makes the daemon stand still for everybody (#1238). That took a moment each time, and while tmux was paused 5 seconds or longer. When tmux doesn't answer, nothing is started, and the answer says so. When tmux falls silent halfway, the answer is that nobody knows whether the session was made. The daemon doesn't make a second one: open the same folder again, or make a session with the same name in the same folder, and you get the one that is there, finished.
- Starting, stopping, restarting or closing an agent, and making a new pane, no longer make the daemon stand still for everybody either (#1238). When tmux doesn't answer, nothing is done, and the answer says so. When tmux falls silent halfway, the answer is that nobody knows whether it was done, and the daemon doesn't do it again by itself. Ask for the same agent again within two minutes, and you get the one that is there, finished, not a second one. A new terminal is different: after a lost answer the next click makes another one, so there can be an empty one too many. The first one stays as it is, because you can be at work in it by now.
- Nor does starting a chat with an agent, or sending text to a pane from another pane (#1238). When tmux falls silent while a chat starts, the answer is that nobody knows whether it started. Ask for the same chat again, and you get that one, not a second one; without that it also appears by itself once tmux answers. When the daemon starts while tmux is silent, the chats in your panes come back as soon as tmux answers; until now they stayed away until the next start.
- A chat that takes over a pane no longer ends what you start there while its agent starts (#1238). It looks at the pane again once the agent is there, so taking over a pane now takes about 1.3 seconds. When the pane is in use, it stays as it is, and the answer says why. When you ask for two chats in the same pane at once, you get one.
- When a tmux hook of yours stops a chat from starting, nothing of that chat stays behind (#1238). A pane that it was about to take over can become a chat again.
- When the name of a new agent's session is taken, the message names that session and says what you can do (#1238).
- A new pane that has no room says so. The message was that the pane could not be cleaned up safely, though nothing had been made (#1238).
- A new pane beside another one no longer puts its mark on the wrong pane (#1238). That happened when the pane to split wasn't the one in use. It did no harm while tmux answered. When tmux took longer than 5 seconds for the split, tmux-ide could take another pane of the same session for the new one and give it the new pane's name. When tmux then missed a second answer as well, tmux-ide closed that pane.
- Opening or closing a terminal the older way, resizing a split, and taking in another tmux server no longer make the daemon stand still for everybody while tmux doesn't answer (#1238). Stopping the daemon no longer waits long for that tmux; the next start removes a view that is left.
- A client of the older kind of terminal that is cut off no longer leaves a tmux process and a terminal behind in the daemon (#1238). On macOS, which has 511 terminals, enough of these can keep new panes from opening.

## 2.9.39

Removed:

- The old command `tmux-ide server`, deprecated since 2.9.0, is gone. Use `tmux-ide --headless` instead. The parts only it and old scripts used went with it: the `/ws/pty` WebSocket, the actions `terminal.stop` and `terminal.respawn`, and `/api/project/:name/terminals`. No app or command of tmux-ide has used them since 2.6.0. A project's old `.tmux-ide/terminals.json` and the token file `~/.tmux-ide/server-token` stay where they are. Nothing uses them any more, so you can delete them.

App and CLI:

- `tmux-ide --help` says what plain `tmux-ide` does: it opens the app, with or without a workspace config, and with `--json` it prints the state of all sessions. It still said that a config changes that. `init` and `attach` now name `tmux-ide start` to start a project's layout, not `tmux-ide`, which opens the app (#1265).
- `tmux-ide app --detachable` no longer cuts you off from running sessions while tmux is paused or very busy (#1198). This also holds when that happens halfway through the start. It took every failure for "no app yet" and could start a second tmux server in the place of the first, whose sessions then ran on out of reach. It now stops, and says what to check. After a crash of tmux it starts as before.
- `tmux-ide`, `start`, `restart`, `attach` and `worktree` no longer start a second tmux server in the place of a busy one either, nor do the team screen when it makes or opens a session, and `tmux-ide serve` when it starts an agent in a new session (#1198).
- `start`, `restart`, `stop`, `status`, `inspect`, `adopt`, `worktree` and the key for the sidebar no longer wait for as long as tmux is paused (#1254). They stop when tmux doesn't answer one call for 10 seconds, say so, and exit with 1. A slow tmux that goes on answering can take as long as it needs. After a change they say that nobody knows whether tmux still does it, and they don't repeat it.
- When tmux gives no answer, `status` and `inspect` say `Running: unknown` with the reason and exit with 1, instead of "no" (#1254). With `--json`, `running` is then `null` and there is a `reason`. A script that tests `!running` still takes that for "not running": test for `running === false`, or look at the exit code. `stop` no longer says that there is no session, `restart` starts nothing, and `worktree remove` leaves the worktree where it is. If tmux stops answering after the worktree is gone, `worktree remove` says that its session can still run, and how to end it. Without any tmux installed it still removes the worktree.
- `tmux-ide start`, `attach` and `worktree` refuse a tmux server older than 3.2 as well, and say which version runs and how to end it. With such an old tmux on your PATH and a newer server, `attach` uses the tmux that comes with tmux-ide (#1198).
- When the team screen can't open a session, it says why; until now it said nothing (#1198).
- When tmux fails or isn't installed, a command ends with one message instead of a stack trace. One case is left: `tmux-ide team assign` on a server without sessions.
- When `tmux-ide worktree create` can't open the session, it says that the worktree is ready and how to open it later.
- `tmux-ide ls`, `team` and `worktree list` no longer say that no sessions run when tmux doesn't answer. They say what is wrong, and the team screen and the sidebar keep their last list (#1244). Without any tmux, these commands still give an empty list and exit code 0. With an old tmux they still list its sessions.
- `tmux-ide send` no longer reports success when tmux refused the text or Enter. It ends with exit code 1, says what did arrive, and with `--json` gives `"ok": false`. When tmux doesn't answer within 10 seconds, it says that it isn't known whether the text arrived. It never sends the text again by itself (#1198).
- `tmux-ide send` and `unadopt` no longer wait forever for a tmux that doesn't answer. `send` and `agent explain` give that as the reason, not "is not running" or "No pane found" (#1198).
- The status bar goes on after tmux was too busy to answer for more than about 10 seconds, and it keeps its buttons meanwhile (#1244).
- With a tmux older than 3.2 on your PATH, `tmux-ide app --detachable` uses the tmux that comes with tmux-ide (#1198). It no longer works on a server that such an old tmux started; tmux-ide needs a server of 3.7 or newer. The message then says which version runs, and how to end it. If there is no other tmux, it says which one it found and what to do.
- With tmux 3.2 to 3.5 on your PATH, `tmux-ide`, `start`, `attach`, `ls`, `worktree`, `adopt`, `send` and `app --detachable` work on a server of 3.6 or newer (#1246). Such a tmux can't talk to that server, so these commands failed with "server exited unexpectedly" as soon as a server ran. They now use the tmux that comes with tmux-ide. This holds for a tmux older than 3.2 as well. A tmux that you chose with `TMUX_IDE_TMUX_BIN` is never replaced; the message then names both versions. Some actions on the team screen and in the sidebar still fail with such a tmux.
- The team screen says why it can't end a session or make a new one; until now it said nothing. When it can't read a session for the preview, it says that too, not "no live session". There and in the sidebar, a failure is shown in tmux's own words (#1246).
- `tmux-ide servers upgrade` no longer says that the old server still runs, or that no server runs, when tmux doesn't answer (#1271). When ending the old server gets no answer within 10 seconds, it looks whether the server ended after all, and goes on if it did. Else it says that nobody knows, that the server can still end later with its sessions, where the snapshot is, and which command is safe either way. When the new server stops answering once your sessions are back, the upgrade stops there and says that nobody knows which are back. It no longer waits without end, or starts a second server beside it.
- `tmux-ide restore` no longer waits forever when tmux stops answering while it rebuilds your sessions (#1198). It stops at that step after 10 seconds, and says that some sessions may be back and what to do next. When you run the same command again, it finishes the sessions that restore left half built, makes none twice, and types no command twice. That also works after a restore that was killed. If restore stopped while it typed the commands of a session (`--run-commands`, `--resume-agents`), the next one leaves that session as it is and tells you to look which ones ran. A session that a project's config builds is the exception: restore names it, with the command that ends it so that it can be built again.
- `tmux-ide restore` and `adopt` no longer stop with "spawn tmux ENOENT" the first time that you use them inside tmux without a `tmux` on your PATH (#1274).
- `tmux-ide restore` brings your sessions back when a line in your tmux config ends the new server halfway (#1198). It then restores them without that config, and says why.
- The background service opens terminals when it runs without a UTF-8 locale, as in many containers and services (#1272). It refused them there, and a session with an accent in its name, such as `wörk`, had none. Accents in the terminal now show as well.
- `tmux-ide restore` and `servers upgrade` work in a locale without UTF-8, such as `LC_ALL=C` (#1271). Restore brought the sessions back there, but said that it couldn't rebuild them, and the upgrade found no server.
- When your tmux is newer than the running server and can't attach to it, the message says so, and how to end that server. Until now it was "not a terminal" (#1246).

Daemon:

- While tmux is paused or very busy, a request for the list of workspaces or sessions, or for one project and its panes, no longer makes the daemon stand still for everybody (#1238). Until now one such request held up all connected apps for 5 seconds or longer. The app that asks can itself still wait for about 10 seconds, and then hears that tmux can't be asked.
- Launching, stopping, restarting or opening a project while tmux is paused no longer stops the daemon for everybody (#1238). When tmux doesn't say whether the project runs, nothing is started or stopped, and the answer says so; until now a stop could say "stopped" then. When tmux falls silent during a stop, the answer is that nobody knows whether it was carried out, and the daemon doesn't repeat it.
- `POST /api/project/:name/send` and `/inject` no longer stop the daemon for everybody (#1238). A message of 200 characters or more to an agent did that for 7 seconds, and a paused tmux for longer. Messages to one pane now go one after the other, each whole. When tmux doesn't say whether the text or Enter arrived, the answer is 409 with `outcome-unknown`, and when only Enter is missing `sent-without-enter`; that was 500. Nothing is typed twice. A caller who doesn't wait for the answer still gets its message typed, but not one who left after the message had waited longer than a second: they may have sent it again.
- On a Mac, stopping or launching a project whose tmux lost its socket file no longer says that the project isn't running (#1259). It says how to get the socket back.
- Launching a project where no `tmux` is on the PATH no longer reports a failure after the session was made (#1258). That happened when the welcome card or the offer for Claude Code was due. The explorer, preview and sidebar panels now use the same tmux as the rest of tmux-ide, too.
- An older app that connects while tmux is paused or very busy is connected within a second. It first gets an empty list of sessions, and hears of the real one as soon as tmux answers (#1238).
- On a Mac, your sessions no longer get out of reach when the disk is nearly full (#1259). macOS then deletes files in `/tmp` that nobody touched for three days, and also the socket of a tmux that runs. While the daemon runs, it now keeps the sockets of its tmux servers from getting that old.
- When that socket is gone while tmux still runs, a new session no longer starts a second tmux beside it, from the app or from a command (#1259). The message gives the command that brings the first one back. One case is left: when macOS doesn't say within 2 seconds which program has the socket, and the daemon doesn't know the first tmux yet, a second one can still start.
- The list of sessions and their agents keeps working with many panes open (#1238). From about 125 panes in all sessions together, the daemon said that tmux couldn't be reached.
- The daemon stops within about 6 seconds when tmux is paused. That took more than 30 (#1238).
- On Linux, a time limit on a tmux call now also holds while tmux is paused and its queue of connections is full (#1267). In nine places the daemon, the upgrade of tmux and the restore could wait there without end.
- The daemon starts when its tmux doesn't answer (#1257), and when it was given the path of a tmux socket and no server runs there (#1091). Until now it stopped in both cases. It takes the server in by itself once it answers or starts, also when it was ended and started again, and cleans up old terminal views then. While tmux doesn't answer, a new session is refused, and no second server is started.
- A command inside tmux works again after that tmux was ended and started again while the daemon ran on (#1268). The app showed the new server, but `tmux-ide` from inside it was refused with "Cannot prove the requested tmux server". While no tmux runs in between, commands can join the daemon too. A command for another tmux server is still refused.
- The daemon's own tmux server keeps its id when tmux is slow at the start and the daemon was given another path to the same socket than before, such as through a linked folder. When such a link leads to another server at the next start, that one gets an id of its own (#1269).
- `GET /api/v1/tmux-servers?reasons=1` says why a server is offline: `no-server` or `not-answering` (#1257).
- Opening a terminal while tmux is paused or very busy no longer makes the daemon stand still for everybody either (#1238). The terminal itself still waits for tmux. One case is left: when tmux falls silent while a client of the terminal attachment API connects, the daemon still stands still for about 5 seconds.
- A WebSocket connection that is refused before it opens, or on `/ws/events` for a missing login, now ends within about a second, also when the client never closes its side (#1231). Until now such a client could keep most of these open without a login. A terminal connection whose ticket is refused after it opened still ends after about 30 seconds.

Mac app 0.1.31:

- When it isn't clear whether a new session was made, the app says so and what to do. "Try again" then never makes a second one, as long as the daemon keeps running and is this version (#1256).
- When the app can't tell whether a rename worked, it says that the name may have changed. It no longer shows such a rename as done (#1245).
- A click on "Set up Tmux IDE" is no longer lost when the app is still starting (#1220).
- The app keeps working with a later version of the daemon that adds something to its answers. Until now it could then say that a new session failed, although it was there (#1245).

## 2.9.38

Security:

- A program that can reach the daemon's port can no longer stop the daemon with a broken WebSocket message. No login was needed for this. From 2.9.33 on, the port is open only to the same computer, and through an SSH connection from the app also to accounts on the computer you connect from. The fault is in 2.5.0 to 2.9.37; up to 2.9.32 the daemon could also listen on the network, if remote access was set up. Only the broken connection ends now.
- A malformed terminal id in the address of a terminal connection no longer stops the daemon. From 2.9.30 on, this needed a valid login; before that, a program on the same computer needed none.
- The deprecated `tmux-ide server` no longer stops after a malformed request or a dropped connection. No login was needed for this.

Mac app 0.1.30 comes with this version of the daemon and has no other changes.

## 2.9.37

Mac app 0.1.29:

- "New session" starts and opens a session with one click, without a form (#1156). It takes the folder's name beside an open session, and a readable name elsewhere. A session is renamed where its name stands, also while it is open in another window or on another device. The code tmux-ide adds to a name in tmux is no longer shown (#1130).
- New themes Neutral and Neutral Dark, and they are the default for everyone who never chose a theme (#1076). The colours of an agent's state are the same in every theme.
- One spacing, one set of text sizes, thin lines between panes, a cursor you can see, and a sidebar you can make wider (#1028, #1132).
- The first session on another machine can be started from the app, and a machine without a tmux server shows as connected (#1095).
- A chat says when its history can't be saved, for as long as that lasts (#1183). A long machine name no longer pushes the usage meter out of its header (#1188).
- Another pane can be chosen while the current one is scrolled up. The sidebar lists each session once on a fresh start (#1154). Typing works again by itself after a window moved to another session and back (#1155). Typing just as a window gets linked to another session keeps you in the terminal: the app comes back by itself within about 30 seconds, and after that Home says why (#1173). A pane that is cut off during heavy output no longer ends the connection of its session (#1113).
- A key no longer answers a permission request under the chat's compact menu, and Return cancels "Remove saved machine" until you move to Remove.

Daemon and CLI:

- `tmux-ide servers upgrade` rebuilds everything on a separate server before it ends the old one, and stops if anything would be missing (#1138). Moving from tmux 3.8 works. `--yes` refuses when a script or command runs in a pane, or when that can't be read. `restore` brings back windows of more than four panes, and takes `--socket-path` and `--socket-name`.
- Relaunching a pane that prints a lot no longer ends the tmux server (#1136). The bundled tmux has the fix, and a relaunch is safe on a server that still runs the older one.
- The daemon and its chats keep running when a chat can't be saved or an agent can't be started (#1178).
- An action with an uncertain result no longer costs an app its connection (#1139).
- Stopping, restarting and typing stay on the daemon's own tmux server, also when another one has a session of the same name (#1150).
- Sending, reading, splitting, closing, zooming, swapping, renaming and chat no longer stop the whole daemon while tmux is slow (#1110, #1119, #1140). A send can answer `busy` or `outcome-unknown`.
- Starting or restarting a project no longer holds up typing in other panes (#1181). That could take up to about three seconds.
- Changing a project's configuration is no longer sometimes refused while another change is just finishing (#1209).
- The app, the terminal interface and the daemon ignore most of what a later version adds, instead of refusing the whole list, message or connection (#1190).
- The 2,900 terminal descriptions of the bundled tmux are read once per install, not at every start; tmux and its libraries are still checked each time (#1123). In a test on one Mac, a start after the first one took 458 ms instead of 761 ms. `tmux-ide doctor` has a new row that reads every file.
- The daemon says when its last tmux server ended and when one starts again (#1085, #1089, #1109, #1126).
- Stopping a project works while it is still starting (#1150). A floating pane shows as soon as it opens, no longer up to a second later.
- `workspace.open` works when the daemon started before tmux, after a rename and after a split (#1149, #1179, #1206).
- Emoji and joined characters take the same cells as in tmux, and the cursor is right after a full line (#1157, #1159).
- A `;` at the end of a name or folder reaches tmux (#1189). The terminal interface opens sessions whose name has a `:`, a quote or a backslash, or starts with `$` or `=` (#1191).
- A click on a long session name in the status bar opens the right session (#1182). Ctrl-Q goes back to a session whose name starts with `0` (#1144). `tmux-ide app <session>` keeps looking for a session just after tmux started (#1152).
- Renaming a session while a window has it open no longer ends the daemon, also when it is renamed in tmux itself (#1170). The Mac app reconnects under the new name.
- Waiting sends keep their order, and are not repeated, when a session is renamed (#1172).
- A pane you come back to during heavy output shows its current picture first (#1167). A link is underlined only when the program asks for it (#1142).
- The changes view shows the target of an untracked link, not the contents of the file behind it.
- Attaching a terminal over HTTP works on tmux 3.8 (#1141).

Going back to 2.9.36 or older: if it says that Ctrl-Q "is already user-bound", run `tmux unbind-key -n C-q` and start it again.

## 2.9.36

Daemon and CLI:

- `tmux-ide stop`, `restart`, `attach`, `send` and the other commands that take a session name reach only the session with exactly that name (#1176). Until now, `app` could reach `app2` when `app` wasn't running. `--session` of the worktree and sidebar commands no longer accepts a tmux id or a window.
- A pane that prints more than tmux-ide can read no longer stops for good when tmux pauses it without saying so (#1158). Seen with tmux 3.7c from other sources.
- Text that ends with `;` arrives complete through `tmux-ide send` without a daemon and through the older HTTP routes; a text of only `;` is no longer refused (#1162). A pane `command` that ends in `\;` arrives as written.
- `tmux-ide config set` and the commands that add or remove panes, rows and teams change the project they run in, also when the daemon was started in another folder; changes made at the same moment are all kept (#1175).
- The terminal interface ends when its terminal is gone (#1164).

There is no new Mac app with this release.

## 2.9.35

Daemon and CLI:

- Text with several lines that is sent to a pane arrives byte for byte (#1145). After a line break, tmux dropped indentation and lines that start with `#`, and joined a line that ends in a backslash to the next one, while the send answered "ok". The command, folder and environment values of a new pane are kept in the same way.
- A send to a pane in copy mode, in another tmux mode or with input switched off is refused, and nothing is sent (#1148). Until now it answered "ok" while Enter or the whole text was lost. `tmux-ide send` and the HTTP routes say why; automation, MCP and plugins get `invalid-target`. If someone enters copy mode in the moment between the check and the send, the old behavior can still happen.

There is no new Mac app with this release.

## 2.9.34

Mac app 0.1.28:

- "New session…" on Home and the sidebar's + work when no tmux server runs on this Mac (#1111). They were greyed out in 0.1.27. If the creation fails, the form says so and can be used again.
- The first session opens once its server is listed, instead of ending in "Created session could not be verified" (#1084).
- Home stays live without a tmux server, in front or in the background, and shows a session started elsewhere (#1081). It went back to "Checking…" or "unavailable".
- Cmd+Return, Cmd+Backspace or Return held down from one permission request into the next no longer answers the second one, and a held Return sends no message (#1112).
- A key answers a permission request only after its card has been in view for 500 ms without a break (#1114). A key pressed while the card is out of view brings it into view. Clicks answer at once. A key press just after a request appears, or while you compose text with an input method, may have to be repeated.
- The newest reading place is saved also when an earlier save is still running, and a switch to another session or Home waits for it, 3 s at most (#1086). Over a slow connection, going Home right after scrolling can take longer than before: a median of 0.2 s at 150 ms per request, and 0.6 s at 300 ms.

Daemon:

- Chat, the remote bridge and port forwarding stay available when the daemon started before the first tmux server, as after a login (#1090). In 2.9.33 they disappeared until the daemon restarted.
- tmux pauses the output of panes nobody views (#1062). In a test on one Mac, 6 million lines in such a pane took 460 ms of daemon CPU instead of 2,193 ms. The first visit to that pane took 390 ms instead of 363 ms. If tmux refuses the pause, everything works as before.
- A pane whose output arrives faster than it can be parsed skips to tmux's current state (#1000). The queue had no limit: it reached 230 MB in a flood of 45 s. Clipboard writes, images and widget markers in the skipped output are still carried out, in order and once.
- A reader keeps their row when a pane's older lines arrive, whole or in pieces (#1000, #1086). A line that has left tmux's history is still lost, and the view goes back to live.
- A late or very large capture of one pane no longer disconnects the other panes of its session (#1067). A pane whose history was too large to load gets it again once it fits: on Retry, or on a new open after a minute or more.
- A program in a pane can't fake the end of a reply from tmux and so end the session's connection.
- A slow or stuck `after-capture-pane` hook of your own no longer holds up a session's output.
- A pane nobody views shows its new name without printing anything.

## 2.9.33

Breaking change:

- `tmux-ide command-center --host` accepts only this machine's loopback addresses: `127.0.0.1`, `::1`, another `127.x.x.x` address, or a name that resolves only to those, such as `localhost`. Up to 2.9.32 it also listened on network addresses, over plain HTTP, and anyone who had the token could type into your terminals. With `0.0.0.0` or any other address, the command now stops with an error. To use the API from another computer, start it without `--host` and run `ssh -N -L 4000:127.0.0.1:4000 user@host` on that computer. The token is still required, also on loopback.

tmux:

- Opening a session in the app no longer changes how it looks in plain tmux (#548). Up to 2.9.32, every window of a session you opened got `pane-border-status top` and a custom `pane-border-format`, and they stayed after the daemon stopped. Now opening sets only `@tmux_ide_*` and `@ide_*` labels, which tmux shows nowhere. Sessions created in the app no longer get the pane title row either; `tmux-ide adopt` still adds it. An update doesn't remove borders that are already there: run `tmux-ide unadopt <session>` for that.
- `tmux-ide unadopt` puts back the status bar, mouse and pane border values you had set on the session and its windows, instead of clearing them (#548). That includes what you changed between two adopts, and it no longer depends on the locale of the shell. It also no longer leaves the session with an empty status bar.
- `tmux-ide adopt` keeps your normal status bar in the first row. Until now that row went blank.
- `tmux-ide unadopt` removes what tmux-ide draws and its keys, but notifications, the event log and session-id capture go on for a session you also opened or created in the app. If you adopted it with 2.9.32 or earlier, open it once in the app before you unadopt it, or they can end.
- Adopting a session while the background updater of 2.9.32 still runs no longer loses the pane borders you had set. That updater overwrote them before `adopt` had saved them.
- `tmux-ide adopt` and `tmux-ide unadopt` take only the exact name of a session. Until now, `adopt z` could draw in another session, one with a window called `zsh` or with a name that starts with `z`, and still print "adopted z". Names with `:` or a leading `=` or `$` work too.
- Pane borders you turn off in a window of an adopted session stay off. Until now they came back within seconds.
- Unadopting the last adopted session removes the server-wide chrome keys, also when the app has other sessions open. The background updater stops when no session is adopted, opened or created in the app any more, also when you close the last one.
- A background updater left running by another version is replaced when the daemon starts and on `tmux-ide adopt`, so notifications go on after an update. The one from 2.9.32 would go on drawing pane borders in sessions you open.
- `tmux-ide restore` adds the status bar only to sessions that had it. Snapshots from 2.9.32 or earlier don't say which those are: restoring one still adds it to every session that was adopted, or opened or created in the app.

Speed:

- A pane that prints without a pause no longer holds up the daemon (#1000). In a test on one Mac, a typed key showed after 8 ms during such a flood, against 314 ms in 2.9.32 (medians), and the pane was up to date 4.4 s after a flood of 20 s, against 11.8 s.
- The first open of a session starts at most 18 tmux processes, for any number of panes up to 60 in the test; 2.9.32 started about 340 for 60 panes. On one Mac, 20 panes opened in 161 ms against 608 ms, and 60 panes in 239 ms against 1392 ms.

Crashes and limits:

- Pane output can no longer end the daemon. Clearing the screen up to the cursor over a full bottom row did, and text inserted inside a wide character or a scroll region below the first row could end the pane's stream. If a pane's output still causes an error, only that pane loads again.
- A client that held a pane's short history no longer loses its stream during a flood (#1017).
- Sessions with up to 256 windows open (#1041). With more than 24, the daemon closed the stream each time and the app kept trying.
- A session of about 120 panes or more opens the first time (#1041).
- A window linked twice in one session opens. Two sessions that share windows no longer keep the other sessions of that tmux server from opening. A session that does share windows can't be shown yet, and the app says so.

Mac app 0.1.27:

- A failed SSH connection says why, with the last lines of ssh or of the machine's daemon log, without passwords and tokens (#936).
- After a refused SSH sign-in the app tries once more on a wake, a network change or a return to the app, and otherwise waits for Retry. An unconfirmed host key waits for Retry (#935).
- Two names for one SSH machine share a connection, and a name that moved to another machine never uses the old machine's (#937). When a different machine answers under a saved name, the app refuses it until you press "Use this machine".
- A session with too many windows or panes, or one that shares windows, returns to Home with one notice, and the app stops trying (#1041).

Daemon:

- The remote-access switch is gone (#1014). It made the daemon listen on the network over plain HTTP, and its one token could type in every pane. The daemon now always listens on this machine only. To reach a machine from another one, use SSH: `tmux-ide app --ssh user@host`. Nothing changes for SSH connections and local clients.
- If you had it on, the first start of the new daemon turns it off, deletes the token from `~/.tmux-ide/app-settings.json` and keeps your other settings. You are told once, in a terminal, the next time you run `tmux-ide` or one of its commands `start`, `app`, `attach`, `daemon`, `doctor`, `ls`, `machines`, `restart`, `status`, `stop`, `team` or `update`. Other commands and the Mac app don't show the message. The old token opens nothing any more: no HTTP route, no events and no terminal. Copies of the settings file that a crashed daemon left behind are deleted too. A damaged settings file is left as it is, and the daemon's log says so.
- For one more release, `app.setRemoteAccess` still answers older clients: `enabled: false` works as before, and `enabled: true` is refused with the code `remote_access_removed`.
- `startEmbeddedDaemon` no longer has the `authToken` option. `bindHostname` takes only a loopback address or a name that resolves to one, and the only credential is the one in `daemon.json`.
- `app-settings.json` is now written readable only by you (mode 0600). A file from an earlier version keeps mode 0644 until tmux-ide next writes it, which includes the removal of the old token.

## 2.9.32

Many panes (Mac app 0.1.26 with daemon 2.9.32):

- The Mac app loads only the window on screen when it opens a session (#975, #1004). 2.9.31 loads every pane, in sessions of up to 24. The four panes you saw last stay up to date in the background, and the daemon sends no output for the other hidden panes. A session of 24 panes in 6 windows opened in about 0.35 s on one Mac, against 1.25 s in the same build with the new mode off, and in 0.9 s against 1.7 s over SSH with a 100 ms round trip.
- The mode is on by itself when the machine that runs tmux, local or remote, has daemon 2.9.32. With an older daemon the app loads sessions the old way, and an older app works with the new daemon as before. There is no setting.
- The first visit to a window waits for its panes to load and for tmux to resize the window. In the released app that took about 0.5 s on one Mac, and about 0.1 s for a window you had just seen.
- Known limit, the same in 2.9.31: a very large session can fail to open the first time, and the app gives no reason. In a test, a session of 120 panes opened and one of 140 did not.
- Going Home and back within a minute keeps the session's connection open (#978). In a benchmark with 24 panes, half of them printing all the time, back after 1 second at Home took 43 and 62 ms in two runs, against 427 ms with 2.9.31's app and daemon code. After 15 seconds it took about 0.6 s. After a dropped connection that returns within a minute, the app fetches only what changed.
- A pane that fails shows a note in its header and is opened again by itself (#976). The other panes keep running.
- Over SSH, pane output is compressed (#991). In a test with two panes scrolling at 100 lines a second, the new mode used 25 KB/s with compression and 442 KB/s without. That output was regular text; other output shrinks less.
- A pane that prints without a pause ends on the right screen when it stops (#993, #980). With 2.9.31 it could stay on old output.
- The daemon sends session, agent and saved-machine changes to Home and the sidebar as they happen, on every tmux server it manages (#979). An idle app makes no requests.

Mac app 0.1.26, with any daemon:

- The app no longer closes a working SSH connection when the Mac's network changes (#1012). Its check asked the daemon for something the daemon doesn't serve, so the check always failed and the session dropped for about a second. The fix is in the app, so it also helps with remote machines still on 2.9.31.
- The app no longer uses a full CPU core in the background at Home after an SSH connection drops (#1009).
- Switching to another window keeps the old window on screen, read-only, until the new one is ready, for at most 2 s (#1004). In tests without this, the terminal area stayed empty for 0.2 to 0.5 s. The pane you chose shows as selected at once, and fast clicks end on the last one.
- When you switch windows in a session of up to 24 panes, the sidebar's rows stay in place and only the selection moves (#1022). In a larger session, the sidebar can briefly list only the new window's panes. While a session reconnects, the sidebar lists it once, with its panes.
- A window you open for the first time shows once, at its final size (#1022). The old window stays up while tmux resizes the new one, for at most 0.6 s. On a connection that needs longer, or when another tmux client holds the window at another size, the window shows at the size it has.
- Choosing another pane of the window on screen no longer shows a "Loading selection" notice (#1022).
- Keys typed right after you choose a pane or a session wait for that pane and arrive in order (#1023). In a test with 0.1.25, keys typed with no gap after the click were lost in 7 of 8 switches. This also covers a session on another machine that is still loading. If the pane isn't ready within 3 s of the first key, or 5 s for a session, none of the keys are sent and a notice says "Not sent. Type again in a moment." Typing works again after a second without a key, without a click. After that notice, start the command again from the beginning: if you go on where you were, only the rest of it is sent.
- When you open something from a session tab, the session history, the command palette, Attention or an agent's row, the first keys don't wait (#1023). They can be lost, or go to the pane you were in. Wait until the new terminal shows before you type.
- After a dropped connection, if the pane says "keys not sent. Type them again when the connection is back.", stop, wait until the terminal is back, and type the command again from the beginning, because what you type straight on can arrive without its start.
- When typing is blocked for another reason, one click on a ready terminal unblocks it, also when the click selects another pane (#1023).
- Status notices in the sidebar show in full, up to 8 lines (#1024). A longer notice, or one that doesn't fit on its single line while the sidebar is hidden, ends in "…" and its tooltip has the full text. The sidebar's last rows can be scrolled clear of a notice. If you scrolled to the end, some empty space stays there after the notice goes, until you scroll back.
- The app sends typed keys before it reads more output, so a pane that prints all the time does not hold them up (#977).

Daemon and CLI:

- `tmux-ide init` works in a folder without a recognized stack, and `--template` finds the templates (#1019). In the installed 2.9.31, `init` stopped with an error there, `--template` said "not found", and a folder with a recognized stack got its config but not the built-in skills.
- `tmux-ide init` keeps a folder name such as `2048`, `true` or `app #2` as the session's name (#415).
- In the terminal app, a click on an agent whose session has to open again now opens that agent (#1034). Sometimes the session opened but the agent's pane was not selected, with no message.
- When a layout changes while one pane prints a lot, the other panes keep their newest output (#976).
- The daemon's work for each update no longer depends on how long a pane's history is (#994).
- Widget panes are recognized at every width (#414). At some widths a space was lost where a line wrapped, and the widget showed as a plain terminal.
- Paths, titles and names that contain a bell, backspace, vertical tab or form feed character are read correctly (#416).
- `tmux-ide --help` says which agents `--resume-agents` resumes by a captured id, and that Copilot resumes only by an id it reports itself (#529).

## 2.9.31

Chat (preview):

- Chat works on a fresh install (#933). 2.9.30 started Claude Code's chat agent as the command `claude-agent-acp` but didn't install it, so a chat failed with "the agent exited during start". The daemon now installs the agent, `@agentclientprotocol/claude-agent-acp` 0.114.0, once per machine into `~/.local/share/tmux-ide/agents/claude-acp` (`$XDG_DATA_HOME/tmux-ide/agents/claude-acp` when that is set), outside tmux-ide's install, the first time a chat starts. Each adapter version gets its own folder there, so a later pin never replaces files under a running chat. It installs with `npm install --omit=optional --ignore-scripts`, so the agent's own Claude Code binary is left out: the shared copy is about 76 MB, and the tmux-ide package doesn't grow. The daemon runs the shared copy with its own Node. A `claude-agent-acp` on the PATH is used only when there is no shared copy and it can't be installed.
- Chat uses your own `claude` (#933). Before each chat starts, the daemon runs `claude --version` (the `CLAUDE_CODE_EXECUTABLE` you set, else `claude` on the PATH, else `~/.local/bin/claude` and the other places Claude Code installs itself) and passes that `claude` to the agent. Chat needs Claude Code 2.1.328 or newer. With an older one, or none, the chat doesn't start and says which version it found and how to fix it, for example "Chat needs Claude Code 2.1.328 or newer, and /usr/local/bin/claude is 2.1.325. Update it with: claude update".
- When the chat agent doesn't start, the chat says why and names the fix (#933): "Chat couldn't start Claude Code's chat agent: it isn't installed. Run: tmux-ide doctor --agents --fix", or that it exited with a code before it answered. A failed install names npm's error. A turn that Claude Code refuses because it isn't logged in adds "Claude Code isn't logged in. Run claude in a terminal and log in, then send your message again."
- `tmux-ide doctor --agents` checks only the agents (#933): the `claude` chats use and its version, which chat agent a chat runs and whether it starts a session (the check goes as far as ACP `session/new`, which starts `claude`), and the Claude login. `--fix` installs or updates the shared copy first. The Mac app's "Run tmux-ide doctor --agents" hint now names a real command. `tmux-ide doctor` shows the same rows.

Remote:

- Paste a screenshot to an agent on another machine (#900; with Mac app 0.1.25). In the Mac app, Cmd-V in a terminal pane with an image and no text on the clipboard uploads the image to the pane's machine and pastes its path; dropping a file on the selected pane does the same. The daemon stores it as `~/.tmux-ide/uploads/<sha256>.<ext>` (directory 0700, file 0600) through a new owner-only route, `POST /api/v2/uploads`, which it advertises in its capabilities. It names the file itself, takes an image's type from its bytes, and refuses uploads over 32 MB. The app converts a Mac TIFF or a BMP to PNG first. A file dropped on a pane of this Mac is pasted by its own path. With an older daemon the pane says to update it; a failed upload, or a pane that changed before the upload finished, is a notice over the pane and nothing is pasted.

## 2.9.30

Chat (preview):

- New pane picker in the Mac app (0.1.24; its Chat row needs daemon 2.9.30; #517, #513). Splitting a pane (⌘D, ⇧⌘D, or a split button in the pane header) opens a list over the new pane: Terminal, Chat with an agent, and Agent in a terminal. Return or Esc keeps the terminal; 1–3 pick a row; typing filters the list, and text that starts no row's name ("ls", "npm test") offers "Run <text> in a terminal" first. Chat with an agent asks which agent (Claude Code), then turns the new pane into a chat with its composer focused. ⌘K, then "new", shows the same list, with Tab to choose right, below or a new window. Hold ⌥ while splitting to skip the picker, or turn it off in Commands ("Stop asking what a new pane should be").
- The terminal app gets the same list (#518): the pane menu's Split pane right and Split pane down open it in the palette, and its New chat (N) opens a chat to the right. In the general palette, a query that starts with ">" runs its text in a new pane.
- The daemon can run an agent chat in a tmux pane (#494, #500, #501, #511). Its agent is `claude-agent-acp`, run as a child of the daemon. The pane runs `tmux-ide chat <id>`, a plain-text view of the chat that sends typed lines as prompts; this command is for the pane and is not listed in `--help`. A chat's pane is shown as an agent: Home, the sidebar, `team --json` and the terminal app's cockpit show its title and whether it is working, waiting for an answer, done or idle. A chat outlives a daemon restart and resumes with its next prompt.
- `tmux-ide action run workspace.chat.create` works (#513). The CLI sends the operation id the action needs and waits up to 60 s for the agent to start. When the daemon refuses an action before running it, `tmux-ide action run` prints the daemon's reason; `tmux-ide config set` still falls back to editing the file.
- A chat can take over the pane the picker opened (`placement: "here"`, #513). The daemon takes only a pane idle at its shell: a running program, a script, or a stopped job (a suspended editor) is refused with "That pane is busy: <program> is running in it." A fresh pane's shell gets up to 3 s to finish its startup files. A running background job, `read` at the prompt, a loop of shell builtins, and a script the shell runs without job control (`exec bash < script.sh`) are not seen, and a takeover ends them.
- With daemon 2.9.30, Mac app 0.1.24 draws a chat pane as a native chat instead of the plain-text view (#503, #504, #510): the transcript with streamed replies, folded tool steps, diffs, a permission card with Allow, Always and Deny, and a composer that sends, steers a running turn and stops it. Home and the sidebar show a chat with the chat badge, its title and its state, and "Needs input: <permission title>" while a permission waits (#511). Stopping or restarting a chat as an agent is refused; close its pane, or use Stop in the chat. With an older daemon the app shows chat panes as terminals, and an older app shows them as terminals too.
- Pictures in chat come in a later release (#900). The composer has no image button or "Paste or drop images" hint, and a picture paste is not taken.

Security:

- `/ws/events` and `/ws/pty` need a credential from every caller, loopback included (#505). A browser can connect only from the daemon's own address; a page on any other site gets 403. `/api` requests from a page on another site are refused too, and CORS answers only the daemon's own address instead of `*`. The CLI, the terminal app and the Mac app already send the credential and send no Origin, so they are unaffected.
- Every `/api` request needs the daemon's local token, loopback included (#509): `Authorization: Bearer <authToken>` from `~/.tmux-ide/daemon.json`, as every shipped client already sends. A local script that called the API without it now gets 401. A token in the URL (`?token=`) is no longer accepted anywhere: not on `/api`, not on `/ws/events` or `/ws/pty`, and not by the deprecated server.
- `tmux-ide command-center` listens on 127.0.0.1 by default instead of 0.0.0.0 (#508, #509). `--host <H>` picks another address. Every `/api` request needs a token, on loopback too: `TMUX_IDE_COMMAND_CENTER_TOKEN`, which must be at least 16 characters, or one the command generates and writes to `~/.tmux-ide/command-center-token` (mode 0600). The command prints the file's path, never the token. If you reached the command center from another machine, start it with `--host` and send the token.
- `tmux-ide server` (deprecated) starts only with `--allow-deprecated` (#508). Each start writes a new token to `~/.tmux-ide/server-token` (mode 0600), and every `/ws/pty` connection needs it. Use `tmux-ide --headless` instead.
- The remote-access QR code holds the address only, no longer the token (#509).

Remote:

- "Forward port…" in the Mac app's Commands opens a dev server on a remote machine at `http://localhost:<port>` on this Mac (#502, Mac app 0.1.24, needs daemon 2.9.30 on the remote machine). It uses the same port number when it is free on this Mac, otherwise a free one, and says so: "Port 3000 was taken; using 54012". The forward shows in its pane's header with a stop button, and belongs to the window that started it. It rides the existing connection to the machine, with no extra `ssh -L`. Only you can use it: a connection from another user on this Mac is closed. The daemon forwards only to its own machine's loopback, never to its own port, and `TMUX_IDE_PORT_FORWARD=off` turns it off.
- A saved machine on a slow SSH link no longer flips to "Reconnecting…" on Home (#498, #886, Mac app 0.1.24). A slow answer keeps the connection; only an ssh that exited, a refused or closed connection, or a different machine answering replaces it. A check after waking the Mac or a network change waits 15 s, not 5 s, before it counts a miss, and replaces a connection only after two misses.
- Home reconnects by itself after the local daemon restarts (#498, #888, Mac app 0.1.24). Before, it could stay on "Reconnecting… attempt 2" until a click.

Installer:

- An install or update no longer stops with "Eight retained releases reached" (#499). When eight releases are kept, `install.sh` and `tmux-ide update` remove the old ones by themselves, with the rules `--prune --yes` uses: the current and previous releases and any release a running process uses are kept. The installer prints how many it removed and goes on. It still stops, naming each release that blocks it, only when none can be removed safely. `--prune --yes` is unchanged.
- `TMUX_IDE_NO_DAEMON_UPGRADE=1` in the environment no longer makes `--rollback`, `--prune --yes` and `--uninstall` fail with "--no-daemon-upgrade is only valid when installing" (#499). The variable applies to installs and updates only. The `--no-daemon-upgrade` flag is still refused with those actions.

Fixes:

- In the Mac app, a Markdown reader pane beside a busy terminal no longer slows the terminal's drawing (#507). A terminal frame next to a 20,000-line reader took 2.7 to 2.8 ms and now takes 0.5 ms, as with no reader.
- `tmux-ide action`, `tmux-ide plugin` and `tmux-ide lua` work when the CLI runs under Node (#514). They were refused with 403: Node's `fetch` sends `Sec-Fetch-Mode` on every request, and the plugin routes refused any `Sec-Fetch-*` header. The routes now refuse only what a browser sends (`Origin`, `Sec-Fetch-Site`).
- In the Mac app, an unfocused chat pane rests on the same card fill as an unfocused terminal (#515), instead of keeping the focused background.
- Chat panes fit narrow panes (#519): the pane header shows the chat's title and state once, the composer's hint shortens and goes below 440 px, Stop and Resume keep only their icon there, and a permission card's answers wrap before any is cut. The daemon's login check finds `claude` in `~/.local/bin`, `~/.claude/local`, `/opt/homebrew/bin` or `/usr/local/bin` when it is not on the daemon's PATH.
- Three tests that could fail on a busy machine no longer depend on timing (#516). Tests only.
- An app test that could fail on a busy machine now reads every state the chat connection enters instead of sampling it (#506). #495 adds a test for Shift+click links.

## 2.9.29

Daemon and CLI:

- A copy that a program in a pane makes with OSC 52 reaches the Mac app, from this Mac or from a remote machine (#465). The daemon reports it on a per-machine connection, `GET /api/v2/bridge`, which it offers only when asked with `POST /api/v2/capabilities?remoteBridge=1`. Only the clipboard selection counts (`c`, or empty). A read request (`?`) gets no reply and no report. A copy over 1 MiB is refused with its size. Each pane reports at most one copy per 250 ms, and the last copy in that time wins. Nothing is kept for a later connection. Apps before 0.1.23 never ask, so nothing changes for them.
- New panes keep 10,000 lines of history instead of tmux's default 2,000 (#492). The daemon's own cap was already 10,000 rows. When the daemon attaches to a tmux server, it raises tmux's global `history-limit` to 10,000 if it is lower, including a lower value from your tmux config. It never lowers a larger limit. The new limit applies to panes created after that; panes that already exist keep theirs.
- The daemon stores a pane's rows compactly, so the longer history costs little more memory (#492). Equal cells share one object, and the row cache keeps a signature of each line instead of a copy. One pane at 80 columns with 10,000 lines of history takes 25 to 28 MiB of daemon heap. In 2.9.28 a pane with 2,000 lines took 20 to 23 MiB, so the new pane costs 1.1 to 1.5 times as much (1.5 times for plain text). Without the compaction, 10,000 lines would take 95 to 113 MiB. tmux keeps its own copy of the same lines, and that memory is not counted here.

Mac app 0.1.23 (with this daemon where noted):

- A copy made by a program in a pane lands on the Mac clipboard, on this Mac and on remote machines (#470, needs daemon 2.9.29 on the machine that runs tmux). The app copies at once only when the pane is the selected pane of the active window and you typed in it in the last 2 s. The pane's header then shows "Copied from <machine>: " and the first 40 characters for 1.5 s. Any other copy waits in that pane's header as "Copy 12 KB from <machine>?", with a button that copies it once and one that dismisses it; a newer copy replaces it. A copy over 1 MiB shows "Copy from <machine> too large" with its size for 4 s. The app never reads the clipboard for this. An older daemon is never asked.
- The setup guide has a second step, "Your machines" (#468). It lists this Mac and each saved machine with its status. Add a machine by typing `user@host` or an SSH alias, or click a Host from your `~/.ssh/config` (literal names only, Includes followed, nothing run). A machine that can't connect stays saved and shows ssh's own reason, with "Copy details" and "Try again". Continue reads "Skip for now" until a machine is added.
- A pane holds up to 10,000 lines of scrollback, and scrolling up keeps loading older lines until that limit or the start of the daemon's history (#471). Before, the app held about 250 lines at 80 columns. Rows are stored compactly: 10,000 lines of coloured text take about 3 MiB at 80 columns, and a pane holds at most 16 MiB.
- A session created or ended on one machine changes only that session's rows in Home and the sidebar (#490, #885). Before, every agent row on every machine went back to "Discovering agents…". Switching to another session on the same machine keeps the sidebar's agent rows. A machine that is away keeps its last known rows, which can't be clicked until it answers again. While rows are on screen and a session is read, Home's status says "Updating…".
- A saved machine whose daemon restarts is reconnected without a click (#490, #887). Each machine retries on its own backoff, which grows to at most 5 minutes with some randomness, and a Home reload no longer resets it. The backoff starts over after 30 s of stable connection.
- Shift+click on a web link in the selected pane opens it in your browser (#491, #889). A Shift+drag that starts on a link still selects text. Cmd+click and Ctrl+click still open on press. Keyboard shortcuts lists Shift-click with them.
- Two app tests that could fail on a busy CI runner now wait for the state they check (#493).

## 2.9.28

Daemon and CLI:

- A pane opens on stock tmux 3.8 whatever its history holds (#473). The daemon's check for tmux-ide's own tmux build used `capture-pane -R -S -`, which tmux 3.8 answers with the whole grid as text (28 MB for about 2,000 lines at 120 columns); the open timed out, and every retry closed with 1011. The check is now `capture-pane -V -R -S 0 -E 0`. A pane whose recoveries keep failing is held from the second failure in a row, 2 s doubling to 30 s, instead of being asked again by every new stream.
- With the bundled tmux, a pane larger than 1,000,000 cells opens (#481). Its first screen carries the newest history that fits 262,144 cells; older rows follow in pieces of the same size. The daemon keeps at most 10,000 history rows per pane, whatever tmux's `history-limit`; tmux keeps the rest.
- A pane held after failed recoveries closes with its own reason, `1013 "pane-held:<ms>:<why>"`, and the time left, instead of `1011 "stream-unavailable"` (#482). Clearing the pane's history ends the hold. A retry the person asks for (`retryAskedByPerson`) lifts the hold for that try; Mac app 0.1.22 sends it from "Retry now".
- One pane that fails to open no longer closes the whole stream (#480). The stream opens without it and tries it again after 1, 2 and 4 s; only if every try fails does it close, with cause `pane-delivery-open-failed` and the pane id. The two refusals that dropped their cause are logged.
- `tmux-ide app` no longer stays on "connecting" for a session with more than 24 panes (#480). It says: "Session too large to stream here: 26 panes, the limit is 24. Move some windows to another session, or open it in the Mac app." (with the session's counts).
- A session that holds a floating pane (tmux 3.7 and later) or a modal pane (tmux 3.8) opens (#486). Before, it failed with "Session has no attachable terminal panes", and the bundled build's layout sync threw "window layout truth is malformed". Floating panes are listed and marked `floating`, not placed in the layout; a floating pane that closes leaves the listing (#487).
- Closing a socket that is still connecting, or one whose peer then sends a bad frame, no longer throws an uncaught `error` in the host process (#469, #479). Under load this crashed the browser helper when Home's catalog connection closed; the same order is fixed in the fallback event connection, the daemon-mismatch close and the pane-stream client.
- The terminal app's responsiveness test caps the event loop's blocked CPU time, not its wall-clock delay, so a busy CI runner no longer fails it (#484).

Mac app 0.1.22 (with this daemon where noted):

- Keys typed while a session reconnects are held, up to 512 keys or 64 KiB for 5 s, and sent once, in order, to the same pane (#472). Anything in doubt drops all of them, and the pane says "N keys not sent. Type them again when the connection is back." A link that gives no answer for 5 s is replaced; waking the Mac or a network change checks every open link at once. From 2 s into a drop the pane shows "Reconnecting…" with "Retry now".
- Keys that cannot be delivered are announced, never sent late (#477, #485). Keys typed as the window loses focus: "Keys typed as the window lost focus were not sent. Type them again." Keys queued when the session's connection is replaced (a pane added by another client, a closed or split pane, a new window): "Keys typed as the terminal reconnected were not sent. Type them again." The same covers the rest of a paste cut short. Each shows once the window is back on that session, until the next key.
- A pane the daemon holds back says why and when it tries again (#482): "Can't open this session: a pane's scrollback is too long to send. Clear it with tmux clear-history, or wait. Trying again in 12 s." or "Can't open this session: tmux could not send a pane twice in a row. Trying again in 12 s.", counting down. The footer and window title say "Can't open this session" instead of "Reconnecting… attempt N". "Retry now" tries at once and reads "Trying…" while it runs (needs daemon 2.9.28).
- Over SSH, a slow link no longer ends in "Couldn't reconnect. Refresh sessions to try again." (#476): an identity check that did not finish is retried. A window opened for one SSH destination reopens its session after the remote daemon restarts.
- A saved SSH machine's Home reloads by itself after a failed load, as the local one does (#475). An SSH connection whose forward has exited is replaced instead of failing for ever. A machine that answers as a different machine stops with "A different machine answered at this address. Check the machine, then refresh sessions."
- Switching to another app and back no longer reconnects Home or the sidebar, and the agent rows stay (#478). With saved SSH machines, the agent rows follow each machine's updates instead of re-reading every session every 5 s.
- A focus change that meets a dead connection no longer stops the window's terminals (#474); the connection is replaced as after any drop. If the terminal loop ever ends while the window is open, it restarts on its own and reopens the session (#483), showing "Connection lost. Reconnecting…" meanwhile; after five quick restarts it shows "Connection lost. Reopen Tmux IDE to reconnect." with the reason.

## 2.9.27

- An npm install of tmux-ide needs Node.js 24 or newer (`engines` is `>=24`); Node.js 20 reached end of life on 30 April 2026, and Node.js 22 is no longer tested. On an older Node.js the CLI exits at once with a message naming Node.js 24 and the running version, instead of failing later with an unrelated error. `tmux-ide doctor` checks for Node.js 24. The website installer is unaffected: it brings its own Node.js 24 runtime (#451).
- A session opens over SSH in 3 round trips instead of 11 with Mac app 0.1.21 (#459, #460). `POST …/sessions/:liveSessionId/attach` opens the session, reads its inventory (v2) and issues the stream in one request, issued through the ordinary issue route with the request's own headers; the daemon picks the window with the app's rule (`attach-window-rule.cases.json`, run by both sides) and ignores a window the client names. The pane-stream upgrade may carry the redeem frame in `X-Tmux-Ide-Redeem` (base64url, at most 4 KiB, one header); the 101 then echoes `accepted`, and a frame sent as well closes the socket. A session an earlier open finished (adopted, one non-volatile alias, every window and pane stamped) re-opens with 2 tmux commands instead of 8. Over a private SSH server with a 150 ms round trip, a test daemon and the app's connection code, the first screen was ready after 502 ms instead of 1966 ms, and at 5 ms after 44 ms instead of 169 ms (middle of 3 to 5 alternating runs, load 3 to 21, both daemons built as 2.9.27).
- A connection that carried the owner bearer stays open while idle for 65 s instead of Node's 5 s; other connections keep Node's default (#459). The Mac app's first open after a pause of more than 5 s found its connection closed and showed "Reconnecting".
- A client that offers capability 124 gets up to 3 patches of a visible pane before it acknowledges the first, while the pane has less than 256 KiB unacknowledged (#454). Seeds, projections, history frames and reseeds keep one delivery in flight; an ACK must name the oldest flight, and a NACK drops every flight and reseeds. The TUI of this release offers 124 and holds up to 3 patches in order; Mac app 0.1.21 offers it to daemons of 2.9.27 or later. Other clients keep one delivery in flight. Through the app's SSH tunnel at a 150 ms round trip, a key's echo went from 252 ms to 166 ms and the slowest 1 in 10 from 318 ms to 172 ms (middle of 3 alternating runs, load about 1).
- History on demand, capability 122 (#435). A stream that offers it gets seeds with the visible screen and the newest 200 history rows, plus a commitment `{rows, digest}` for the older rows; the client asks for older rows with `terminal-delivery-history-request` (1 to 2000 rows) and they arrive newest first in `history` frames of at most 131072 cells, each proved against the commitment. A trim takes the unloaded rows first. Clients that do not offer 122 are unchanged. Switching to a window of 10 panes with about 2000 rows each sent 184 KB of seeds instead of 1607 KB. Mac app 0.1.21 offers 122 to daemons of 2.9.27 or later.
- A history frame costs the daemon and the client only the rows it sends (#456). The daemon sizes each frame from the last frame's bytes per row, or a 32-row sample, instead of encoding up to 1638 rows to send about 91; the client checks a frame against the old commitment plus the chunk without reading the loaded rows again. In a reviewer's bench at load 70 to 90, daemon time per frame went from 199 to 259 ms down to 26 to 65 ms.
- In `config.json`, `theme.light` and `theme.dark` name the presets that `theme.mode: "system"` uses when the host is light or dark; each is kept only when it names a preset of that appearance (#458). The TUI reads them; Mac app 0.1.21's setup guide writes them.
- `browserKind` has tests for a malformed control value and endpoints with pid 0 and -1, which never make a pane native (#445).

## 2.9.26

- A pane at tmux's `history-limit` no longer costs a capture of its whole history and a full seed to every client each time it pauses. At the limit tmux collects the oldest tenth of history at once; the replica now does the same instead of dropping one row at a time, so the history check 250 ms after output finds no gap and does not reseed (#430). Over the Mac app's SSH tunnel at 5 ms round trip, with three neighbour panes printing 20 lines a second at the limit, the slowest 1 in 10 single keys went from 268 ms to 24 ms (median of 3 runs).
- A client that is behind on a pane at its history limit gets a patch with `historyDelta { trim, append }` instead of a seed carrying the whole history (#423). With three neighbour panes redrawing heavily, seeds per 7 s run went from 70 to 143 down to 48 to 52.
- One pane-stream connection's busy panes no longer queue ahead of the pane you type into (#424). A pane waits while the connection's other panes have at least 256 KiB unacknowledged for at least 30 ms, and goes when one of them is acknowledged or after 250 ms at the latest; the pane of the last accepted input never waits. With heavy neighbours at 5 ms round trip and a 50 Mbit cap, a single key's median went from 429 ms to 233 ms.
- A pane stream can be issued for one window with `semanticWindowId`, so a session of more than 24 panes can be opened window by window; the 24-pane limit applies per window (#806, #429). Its panes must be exactly the window's panes; panes of other windows never enter. With capability 119 or 120 the stream follows its window in place; without it a change closes 1012 as before. The scoped inventory with `?version=2` lists windows and their panes, and the scoped sessions list with `?version=3` adds `largestWindowPaneCount`. Requests without the field or the query behave as before. Mac app 0.1.19 uses it with a local daemon of 2.9.26 or later.
- A pane stream that opens just after another client changed the session's panes subscribes to the layout again after 150 ms and 400 ms, instead of closing with 1011 `stream-unavailable` ("trusted inventory … lacks verified identity") (#422). A refusal for a changed pane set still closes 1012 at once.
- A terminal-delivery offer may carry up to 16 capability numbers instead of 9 (#433).
- Layout panes carry `browserKind` (`native`, `plain` or null) for clients that offer capability 123, so a client can say when a `terminal-browser` pane has no tmux-ide controls (#718, #438). No released Mac app offers 123 yet; other offers get the same layout panes as before.
- The installer's eight-release cap and `--prune` skip releases that a running process uses (its executable or a loaded library), so prune no longer removes the binary of a running tmux server. The advice no longer says to stop processes, and prune reports how many releases it kept in use (#420).
- The release workflow refuses a tag whose committed `bin/cli.js` differs from a build of its sources (`pnpm run check:cli-bundle`). The copy committed at v2.9.25 lacked #723 for git installs (#421).

## 2.9.25

- A terminal stream follows a pane that another tmux client splits off or closes, instead of closing with 1012 `topology-changed` and reconnecting (#723). A client that offers the new stream capability (119, or 120 for 118 and 119 together) gets a `topology` frame naming the panes added and removed; the new pane opens on the same stream and the removed one ends. Mac app 0.1.18 offers it to a local daemon of 2.9.25 or later; before, it showed "Reconnecting… attempt 1" for 0.8 to 4.3 s. A client without the capability gets the same frames as before, and the TUI does not offer it yet. A pane enters a stream only when the stream was issued for its whole session and the daemon's inventory of that same runtime session lists it; otherwise the stream closes as before.
- Fix a stream closing with 1011 "Window ownership is being verified" on the next key or resize after another tmux client created or killed a session (about every second change in a soak). The daemon reads window ownership again at once and holds keys and resizes for up to 2 s or 256 frames meanwhile, then delivers them in order. In the reproduction the stream closed after 2 keys before; with the fix it took 379 keys and stayed open.
- Fix a daemon restarted after its tmux server was replaced exiting with "Cannot prove the requested tmux server" (`tmux-server-unproven`) when tmux answered slowly. The generation is started again up to four times, 250 ms to 1 s apart. In the reproduction (tmux answers delayed 0.3 to 1 s) it died in 5 of 6 runs before and survived every run at 0.3 and 0.6 s after; with every answer over 1 s it still exits.
- Reading the session and opening each pane while a stream opens are tried again after 150 ms and 400 ms before the stream closes with 1011. Every 1011 close is logged with a cause; a ready frame that could not be sent logs `ready-frame-failed`.
- A key typed as tmux restarts the daemon's control client no longer closes the stream with 1011 "Input target lifetime unavailable". The key is dropped and logged once per pane; the pane's delivery reports the end.
- With `window-size latest`, a focus or resize in the Mac app makes its client tmux's latest again, so a terminal attached to the same session no longer keeps the window at its size and tmux no longer re-wraps the app's output mid-word when that terminal leaves. Only a focus or a fit does this, never a timer (#695).
- Kitty images placed without columns and rows are sized with the cell size the Mac app reports instead of 10x20 px. 10x20 applies until a window reports its size.
- On a stock tmux server, a pane whose screen or history holds a tab character loads; before, the session never connected (#696, #737). Captured tabs are placed at the default stops; `tmux-ide doctor` and Troubleshooting say when a line can be a few columns off.
- The background service writes the crash snapshot every 30 s when its default tmux server changed, also when no session is adopted, so a server started by plain `tmux` has a restore point. A new server no longer replaces a dead server's snapshot while the snapshot names a session the new server lacks; `tmux-ide doctor` says when a restore point is kept and which sessions are missing (#783).
- When the tmux socket cannot be read, `GET /api/sessions` and the `/api/project/:name` routes answer 503 `tmux-unavailable`, and `GET /api/events` no longer reports every session as removed (#753). The TUI's session list says tmux is unavailable instead of showing no sessions.
- The installer releases its lock on every exit, including SIGHUP, SIGQUIT and SIGPIPE, and takes over a lock whose owner is gone (#751). On Ubuntu 26.04, whose `mkdir` can report success to two racing calls, two installers could both hold the lock; a lock now belongs to the run that creates its claim file.
- The installer no longer reports "daemon could not be moved" while launchd is still starting the new daemon: it waits up to 60 s for the new daemon's record, and warns at once when the old daemon is still running.
- `tmux-ide update` and `--dry-run` ask the npm registry (3 s timeout) before saying "up to date", and say so when it cannot be reached (#745). A failed update prints one line instead of a stack trace.
- `tmux-ide update --daemon` with a newer daemon running says the daemon was left running and how to run this version's daemon; `--json` reports `kept-newer` with `cliVersion`.
- `tmux-ide app` started from a deleted directory starts from the home directory instead of crashing with `ENOENT uv_cwd` (#585).
- Unadopting one session keeps the server-wide chrome keys (popup key, status-bar clicks, right-click menus, Alt and prefix keys) while another session on that tmux server is still adopted.

## 2.9.24

- Fix a tmux server that could not exit after a daemon was killed. A daemon that dies without a clean stop leaves its control clients attached to the tmux server. `tmux kill-server` then never finished, no new server could start on the socket, and the next daemon answered 503 to every read of that server (16 minutes in the run that found it, until the daemon was stopped). A daemon now ends tmux-ide control clients whose daemon is gone: when it takes over a tmux server, and again when the server lists no sessions or does not answer. Its own clients, another running daemon's and other programs' control clients (`-CC`) are left alone. In the reproduction, with such a client present before the next daemon starts, `kill-server` never finished before and the server exits in 100 ms now; with one appearing while the daemon runs, the server exits in 600 ms and a new server is served 6 s later.
- Fix a daemon that exited at startup with "Trusted semantic pane discovery failed" when another tmux client changed panes while the daemon read its first inventory. The read is repeated, up to four times.
- Fix opening a session answering 503 when another tmux client split or closed a pane during the open. The daemon checks again, up to three times, before it refuses.
- Fix a click on an agent in the TUI right after its pane appeared. It did nothing, or said "That agent changed or disappeared", and a second click worked. The TUI now waits up to 3 s for the agent list to settle, showing "Waiting for agent…", and sends a selection again when the daemon was not ready for the new pane. When the pane cannot be selected, it says so.
- The daemon's hook check no longer reads a failed check as replaced hooks. A `show-hooks` call that timed out or could not start was logged as `hooks-replaced`, and the daemon removed and installed its hooks again. Only hooks a successful check shows to be missing are repaired now.
- The hook check slows down while a tmux server keeps failing it. On a server that was shutting down but could not exit, the repairs cost about 400 tmux calls a minute.
- A window that tmux renames after its running command no longer counts as a change to the terminal inventory.
- New daemon log lines: why a read of a tmux server answered 503 `server-unavailable`, a warning once a minute while a tmux server lists no sessions or does not answer, the control clients the daemon ended, and each refused client request with its reason.

## 2.9.23

- Fix the daemon closing every terminal stream while it stayed up. Listing the tmux servers asked each one a question with a 500 ms limit, and a slow answer or a tmux that could not be started counted as "server gone": the daemon dropped its connection to that server, closed its streams and built a new connection on the next list. The Mac app lists servers on every catalog read, session open and session create, so it lost its terminals most often. In the reproduction (tmux answering in 0.7 s, one list request, one open stream) 2.9.22 closed the stream and took 5.7 s to answer; 2.9.23 closes nothing and answers in 0.5 s. A tmux that cannot be started because the process limit is reached gave the same drop before and gives none now.
- Read requests (`GET /api/v1/tmux-servers`, `GET /api/v1/automation/panes`) can no longer retire or replace a tmux server connection. A background check every 2 s does that, and only on evidence that the server changed (its socket was replaced, its process is gone, or another process answers), confirmed by a second probe. A connection that fails to build is logged and retried, from 500 ms up to every 30 s.
- A daemon stop after SIGTERM or SIGINT is bounded. After 10 s without progress, or 25 s in all, the daemon logs the teardown steps still open, removes `daemon.json` and exits 1. Two waits on the stop path that had no limit now have one. Why a daemon sometimes did not stop after its tmux server was replaced is not found: it did not happen in 74 local runs.
- Clients keep re-reading a terminal inventory the daemon refuses: after 250 ms, 500 ms, then every 1 s for up to 15 s, then by reconnecting after 1, 2, 4 and up to 30 s. Before, the client stopped after two quick retries and kept showing a stale terminal.
- The daemon announces when a session's terminal inventory is readable again, so an idle client re-reads it.
- Two daemons on one tmux server no longer remove each other's hooks. A daemon's hook install removed every tmux-ide daemon's hooks, and each gap lost `send-keys` and `capture-pane` observations and made clients re-read the terminal inventory. A daemon now removes only its own hooks and those no living daemon owns. A daemon older than 2.9.23 on the same server still removes everyone's.
- Add a heartbeat on terminal streams and the events socket. The daemon pings every 10 s and drops a connection after 3 unanswered pings, so a half-open stream no longer looks like a frozen terminal.
- Every synchronous tmux call has a 5 s limit. One hung tmux call could freeze the whole daemon, including its signal handling.
- An absent or stale tmux server costs a file check or a connect, not a tmux process. A refused connection never retires a server connection, and on macOS touching the socket file no longer does either.
- A daemon restart in place keeps its port. A restart whose stop hangs exits after the stop limit.
- With `--json`, all log records go to stderr, so stdout stays one JSON document.
- Fix a terminal inventory read answering 503 when it was overtaken twice by changes; it now keeps reading. This was one cause of a click on an agent that had just appeared doing nothing.
- The daemon checks its healthy hooks every 5 minutes instead of every 30 s: with three tmux servers, 5.8 idle tmux processes a minute become 0.6.
- `tmux-ide doctor` adds a "tmux server" row with the socket the daemon uses, and warns when this shell's tmux (`TMUX_TMPDIR`, or a tmux started with `-S` or `-L`) means another server. The daemon announces on the events socket when a tmux server comes online or is retired.
- Heavy output in a viewed pane no longer slows tmux itself. The daemon committed after every write; it now skips a commit while more output is queued. With a 2 MB flood and one viewer, daemon CPU time fell from 2.16 s to 1.05 s and tmux's own time to produce the output from 1557 ms to 616 ms.
- A pane nobody has watched for 10 s is parked: tmux pauses its output to the daemon and the daemon keeps the last frame. On return the last frame appears as fast as before, and the current content follows after about 250 to 290 ms instead of 100 to 130 ms, longer on a heavily loaded machine. Agent status is not affected.
- The daemon uses less memory at rest: its process footprint fell from 327–333 MiB to 283–288 MiB.
- The fleet poll slows from every 500 ms to every 1 s after ten unchanged reads, and returns to 500 ms on any change or new subscriber. That halves its tmux processes while idle. No CPU saving was measured.
- On tmux 3.8 servers, a window with `pane-border-status` set to `top-floating` or `bottom-floating` can be opened. Before, its session had no pane to attach to.
- Opening a session on an agent works on a tmux server that is not tmux-ide's own. Before, it answered 503.
- Browser panes and the Markdown reader work on a tmux server that is not tmux-ide's own. Before, both answered 503.
- When the tmux socket cannot be read, the workspace catalog answers 503 `tmux-unavailable` instead of an empty session list.
- The daemon starts on a tmux socket whose path is too long once `/tmp` is written as `/private/tmp`. Before, it exited at startup.
- A terminal stream now closes with 1012 `tmux-server-retired` when its tmux server is gone or replaced, and 1012 `daemon-restarting` when the daemon restarts in place. 1001 `daemon-shutdown` means the daemon stops.
- New daemon log lines: every tmux server connection kept after a failed probe, retired, built or failed to build, with the trigger, the probe's duration and its error; each daemon restart in place with its trigger; a slow or failed stop with its slowest steps.

## 2.9.22

- Add a Markdown reader. `tmux-ide open notes.md` opens an existing `.md` or `.markdown` file in a new pane beside the current one. In the Mac app (native alpha 0.1.16) the pane shows a native, read-only reader with live reload, find (Cmd-F) and copy; in a terminal it shows `tmux-ide show`. The daemon gives the reader only the file the pane was opened on, up to 4 MiB, and images only from the file's folder or its git repository. Remote images are never fetched, and raw HTML stays text. A Markdown file that does not exist now fails with `FILE_NOT_FOUND` and creates no pane, instead of opening in the browser. See "Markdown reader" in the docs.
- Add `tmux-ide servers upgrade`, which moves a running tmux server onto tmux-ide's own tmux. It saves and checks a snapshot of every session, names the machine and socket it is about to end, asks (default No), restarts the server and rebuilds the sessions, resuming agents. `--yes` alone refuses while an agent may be mid-turn, a program may be an agent, or a session that is not restored runs something; `--yes --end-running-agents` ends them. The restart runs in a background process, so a closed terminal, Ctrl-C or a dropped ssh connection can't stop it halfway. Running programs, shell state and scrollback do not come back, and an agent comes back without the extra flags it was started with: a Claude Code pane returns as `claude --resume <id>` without, for example, `--dangerously-skip-permissions`. See "Move to tmux-ide's own tmux" in the docs.
- Start a new tmux server with tmux-ide's own tmux when none is running, even when another `tmux` (such as Homebrew's) is first on PATH. A running server keeps the PATH `tmux` as its client. Set `TMUX_IDE_TMUX_BIN` to a tmux to use it for everything, as before. A socket file left behind by a crashed server no longer counts as a running server.
- Add `tmux-ide restore --from FILE`. `restore` now rebuilds the other sessions when one fails, lists the failure, and prints when its snapshot was saved.
- `tmux-ide doctor` points the "stock tmux" and "older tmux-ide tmux" rows at `servers upgrade`, names what a plain `tmux` runs, and fails a "crash snapshot" row when the snapshot misses a running session, with its age.
- Add the Linen and Linen Dark theme presets, the pair the Mac app uses for its System theme, to the TUI's theme picker.
- Fix clicking an agent that has just appeared on Home when its session is already open. It said "That exact agent terminal is no longer available" until a second click. Home now waits up to 5 s for the session to list the agent; keys typed meanwhile go to that agent's pane, or are dropped if it never appears.
- Daemons from this release serve the Mac app's pane-stream capability 118, which adds the reader. Mac app 0.1.16 asks for 118 in place of 117, so until a remote machine runs 2.9.22 its daemon sends that app no browser favicons and sends terminal graphics uncompressed. Everything else works as before.

## 2.9.21

- Add Lua plugins. A plugin adds commands to the TUI's F5 palette and to `tmux-ide action`. Plugins in `~/.tmux-ide/plugins/` run only after `tmux-ide plugin consent`, which lists what each asks to do; `~/.tmux-ide/init.lua` is your own file and always runs. Each plugin runs in the daemon's plugin host with its own Lua state, time limits and memory cap.
- Add the `plugin` (list, reload, logs, consent, revoke, example), `action` (list, run) and `lua` (run, api, describe) commands.
- Add the `worktree-tasks` example plugin: start, open, list and remove git worktrees as tasks from the palette. It runs no programs.
- Run programs from a plugin on macOS in a sandbox that keeps them away from tmux-ide's private files (the daemon's record, consent records, plugin stores and app settings), the daemon and, unless the plugin may type into panes, the tmux server. Consent calls any program outside a short list of text tools "full control". On Linux, plugins cannot run programs unless `TMUX_IDE_PLUGIN_EXEC_LINUX=1` is set.
- Add `tmux-ide worktree create --plain`, which opens a plain session without the branch's layout, and `--no-git-hooks` and `--require-session`, which plugins use.
- `tmux-ide plugin`, `action` and `lua` print their usage for `--help` or `-h`.

## 2.9.20

- Ship the 2.9.19 changes. 2.9.19 was tagged but never published to npm, because a release check failed on GitHub's new macOS runner image.
- Fix that release check: OpenSSH 10.5 prints `sshd -T` setting names in mixed case, and the check only accepted lower case. It now compares names without case and values exactly, and names the check that failed.

## 2.9.19

- Show pane dividers in the Mac app on a tmux server started by tmux-ide's own tmux from before 2.9.6. That tmux has some of tmux-ide's commands but not the one dividers used, so it got no dividers. It now uses the same guarded `resize-pane` as stock tmux.
- Report this case in `tmux-ide doctor` as "older tmux-ide tmux: reduced features (restart it with tmux-ide's own tmux for every feature; that ends its sessions)".

## 2.9.18

- Show pane dividers in the Mac app on a tmux server started by a tmux without tmux-ide's own commands, such as Homebrew's 3.7c or 3.8. They had no dividers, and the app gave no reason. Each drag is one `resize-pane` that tmux runs only if the window's layout still matches; if anything changed it, nothing moves.
- Report which tmux a server runs in `tmux-ide doctor`: "bundled tmux: full features", "stock tmux: reduced features", or "this tmux has only some tmux-ide commands: no pane dividers".
- Keep the daemon's tmux replies in step when one command in a list fails: tmux skips the rest of that list, and the daemon now expects that.

## 2.9.17

- Fix `tmux-ide update` on slow connections, below about 1 MB/s on macOS and 1.6 MB/s on Linux. The runtime download had 30 s for the whole transfer; it now aborts only after about 30 s with no data, within a 15-minute budget, with up to 3 attempts per file for transient failures. Stalls and network errors no longer blame the release assets.
- Say so when `tmux-ide update --tui-binary` or `tmux-ide app` waits behind another download of the same version.
- Give up on stalled downloads, not slow ones, in `install.sh`. It allowed 180 s per attempt, and Node.js alone is over 50 MB, so it needed about 300 KB/s. It now allows 900 s per attempt and aborts after about 30 s with no data. The native alpha installer gets the same per-attempt limits, without retries, up from 300 s for a 144.6 MB archive.
- Queue fewer concurrent daemon requests: 8 concurrent `/api/v1/tmux-servers` requests take about 2× one request instead of 7×, because callers share a refresh that is still queued, and `/api/resources/fleet-catalog` about 2× instead of 8×, because it no longer blocks on tmux.
- Hash terminal rows more cheaply in the daemon during heavy output, with the same digests. Large floods do not finish faster.
- Wake the Mac app's UI when new app state arrives, instead of on the next 16 ms tick. This ships in native alpha 0.1.13.
- Fix a `daemon service restart` race that could report a daemon that was shutting down, followed by a stale record in `daemon info`.
- Use the new tmux-ide icon in the notifier, the website and the README. The Mac app gets it in native alpha 0.1.13, with light and dark versions on macOS 26. The website's browser tab icon follows the system appearance.
- Point the website's release pill, release metadata and retired-page redirects at the current version. They still linked to 2.9.4.

## 2.9.16

- Keep the Mac app connected when one pane's update is rejected: the daemon re-sends that pane alone, the other panes keep updating, and the "Input interrupted — reselect pane" failure no longer takes every pane down.
- Reconnect only the terminal stream after a drop. The last frame stays on screen, read-only, with a "Reconnecting… attempt N" badge and a Retry button. Retries continue with backoff for as long as it is the same daemon. Keys typed during a drop are refused with a notice and never replayed.
- Recover typing after a daemon freeze, as during a Mac sleep, and keep a pane whose source closed on screen with an "unavailable" badge.
- Reconnect with the session's current panes when a pane is split in or closed from outside the app, in about 0.5–1 s, keeping the frame on screen.
- Open sessions whose panes tmux paused (a stalled daemon, as during a Mac sleep) faster: frame identity reuses cached row hashes, so after a 5 s stall 8 panes open in about 1 s instead of 2–4 s.
- Keep the app's session catalog alive after a single error instead of closing it; it reconnects or shows a notice with backoff.
- Push the session catalog and agent state from the daemon instead of polling. An idle Home makes 3 requests a minute instead of 291, and Home appears after 8–9 requests instead of 16 in the same test.
- Cache the daemon identity check per daemon instance, behind a live-process check and a re-check every 5 s, so a dead daemon's port doesn't receive credentials.
- Keep agent rows on screen while they refresh and update only the rows that change. The daemon reads agent state every 500 ms, so state changes show within about 1 s in the app and the TUI.
- Redesign Home: one table of sessions grouped by machine, with each project's own favicon, windows and panes, last activity, "attached", and the agent's state on its session's row. A "needs input" pill filters to sessions waiting on you. The separate Agents section is gone.
- Add a v2 sessions resource with favicons, window counts and last activity. Favicons are read only from fixed names in the session's folder, without following symlinks, capped at 32 KB and cached. Older apps and daemons keep working.
- Check every favicon before decoding it: images over 1024 px a side (SVG over 512) or about 4 MB decoded are refused, and SVGs that reference anything outside themselves are refused. A refused favicon shows the terminal icon.
- Remove the tab-style pane titles and shrink the pane margins to 8 pt.
- Log the cause of every stream drop on both sides: the app names the rejecting check and pane, and the daemon logs each fault and stream close.
- Print a notice when `tmux-ide open` falls back to a browser that has no native controls. The check is bounded to 2 s and never applies to the bundled browser.
- Fix a startup crash when the Mac app binary runs without arguments.

## 2.9.15

- Discover the browser bundled with the managed Mac app when running `tmux-ide open`, while preserving explicit browser overrides and PATH fallback.
- Add scoped native browser navigation with back, forward, reload/stop and a Cmd-L address editor. Browser commands validate the live pane and browser instance before execution.
- Add Cmd-T for terminal windows, Cmd-D / Cmd-Shift-D for splits, Cmd-W for close confirmation and Cmd-Shift-[ / ] for window switching.
- Preserve the previous frame briefly during verified window transitions, and stabilize divider dragging while terminal output changes.
- Put window tabs in the top bar, reduce sidebar typography and remove excess pane padding.

Native changes require the separately distributed alpha **0.1.10, build 2026102801** and the updated daemon. The Mac app includes the managed terminal browser; native assets remain outside npm. The browser's optional `action` automation helper is not bundled. This release makes no measured GUI/TUI performance-parity claim.

## 2.9.14

- Add `tmux-ide open [url]` to open an installed terminal-browser in an explicitly targeted tmux pane or window, with safe argument handling and clear missing-browser errors.
- Redesign the native workspace with rounded pane cards, continuous header/content surfaces, compact session navigation, and window tabs. Remove duplicate session tabs and the connected footer.
- Fix pane divider activation and terminal content sizing, and add pane focus and zoom shortcuts with keyboard badges in menus.
- Carry bounded browser favicon updates to native pane headers and window tabs when using the prepared terminal-browser integration.
- Keep native browser image observers scoped to their pane and discard stale surface handoffs during resizing without tearing down the image connection.

Native UI changes require the separately distributed alpha `0.1.9`, build `2026102701`. Updating npm alone does not update the GUI. Terminal-browser remains a separate installation; native pixel surfaces and favicon support require the prepared development integration. Native browser navigation controls are not part of this release.

## 2.9.13

- Move native GUI discovery, session catalogs, agent operations and SSH connections into Rust. The normal native path no longer starts the Node metadata helper.
- Update terminal state hashes incrementally when rows change, and negotiate bounded lossless image compression for compatible remote clients.
- Keep image delivery responsive when the native window is backgrounded and restored, without disconnecting on a full image queue.
- Add authenticated local macOS pixel surfaces with bounded frame retention, GPU retirement and Kitty fallback. A separate development patch integrates terminal-browser; the external browser is not bundled or automatically updated.

The native GUI changes require the separately distributed native alpha `0.1.8`, build `2026102601`, and the matching updated daemon. Updating npm alone does not update the GUI. Existing tmux sessions are preserved. No physical typing-latency or GUI/TUI performance-parity claim is made.

## 2.9.12

- Add opt-in binary terminal and image delivery, byte input, and alternate-screen projections for clients that negotiate those capabilities. Existing clients retain their current delivery path.
- Add bounded, expiring local image leases with inline fallback. Reuse unchanged ownership journals instead of flushing them for every shared lease, and verify immutable file metadata before cleanup.
- Keep deferred-history receipts separate from complete-state acknowledgements, and reject unsolicited projections in existing complete-state clients.

- Move the native GUI terminal stream and input into Rust, keeping the Node broker for discovery, SSH setup and application metadata. Retain unchanged terminal rows and apply changed rows directly.
- Preserve queued typing and paste through terminal recapture during resize. Reject commands admitted while backgrounded, including stale resize requests during rapid refocus.
- Preview divider movement locally and commit the exact terminal geometry on release. Improve initial pane selection and add Cmd-click links in GUI terminals.

The matching native macOS alpha is `0.1.8`, distributed separately from CLI/daemon `2.9.12`. Updating the CLI does not update the native app. Existing tmux sessions are preserved. This release makes no measured typing/scrolling speedup or TUI-parity claim.

## 2.9.11

- Add negotiated compact and binary terminal frames to the native GUI bridge, with incremental row updates and full-frame recovery when a delta cannot be applied. Older peers keep the existing snapshot path.
- Bound frame and image ingestion, consolidate the live helper into the browser process, and reuse immutable terminal rows to avoid repeated serialization and validation work.
- Stage pane-divider and window sizing changes until geometry settles. Keep transient native status messages from resizing the terminal grid.
- Hold immediate typing during a same-window pane switch until the selected pane is confirmed. Preserve input order, reject changed target lifetimes, and require explicit recovery after rejection without replaying uncertain input.
- Use the selected pane's content height for native history page navigation, and admit newly created panes after verified discovery catches up.
- Preserve an agent pane selection across a bounded terminal UI rebind without redispatching an uncertain selection command.

The matching native macOS alpha is `0.1.7`, build `2026102201`, distributed separately from CLI/daemon `2.9.11`. Check the native release page for availability; updating the CLI does not update the native app. Existing tmux sessions are preserved. This release makes no measured speedup or native-parity claim. A direct Rust daemon client and zero-copy local images remain deferred.

## 2.9.10

- Improve native GUI typing over SSH by keeping terminal input responsive while earlier input is still in flight.

The typing fix requires native app 0.1.6, distributed separately, and CLI/daemon 2.9.10. Check the native release page for availability. Existing tmux sessions are preserved.

## 2.9.9

- Preserve terminal pane dimensions when the native GUI loses focus or a viewer releases control. Background viewers still release input authority, and other attached tmux clients can take over sizing.

Existing tmux sessions are preserved. Update the running daemon to use the fix; the native app is distributed separately.

## 2.9.8

- Let pane discovery settle across a concurrent window creation or split instead of rejecting a valid new pane after one changing inventory read.
- Answer kitty graphics file and shared-memory probes with an unsupported-media response so clients fall back to inline images. Preserve placements across image redraws and apply root-frame edits.
- Keep deflated image frames compressed until the native app decodes them off its UI thread, discard superseded redraws, and retain the last decoded frame while its replacement loads. Placeholder cells paint blank beneath transparent image pixels.
- Report fractional native cell dimensions to supported tmux servers so graphics clients size their images without accumulated rounding error. Clip partially visible cursor images and retain anchors across capture reseeds only when their coordinates remain valid.
- Bound legacy image decompression and enforce image-memory and placement limits after redraws.
- Document graphics setup for existing shells and the distinction between an updated CLI and an older running tmux server.

The native app is distributed separately. Existing tmux sessions are preserved.

## 2.9.7

- Support stock tmux 3.8 capture output without requiring users to replace or restart their tmux server. Detect its textual raw grid format and use the existing stock capture path instead of repeatedly closing terminal streams.
- Observe daemon retirement after concurrent shutdown transport failure.
- Never leave session input authority with a viewer whose connection has gone: a refused controller handoff or a failed release could leave every other viewer waiting for input. A viewer asking for input now reclaims a controller whose holder lost its lease; live holders still hand off normally, so only one client types at a time.
- Forward kitty graphics protocol images from tmux panes to the native alpha through a separate daemon side channel; the bundled tmux acknowledges them. Disable with `TMUX_IDE_KITTY_GRAPHICS=0`.
- The installer restarts a running older daemon on the new release and, on macOS, repoints launchd jobs that start an older tmux-ide copy at the managed launcher, keeping a backup. It names a shadowing tmux-ide on PATH with its version and removal command. Opt out with `--no-daemon-upgrade` or `TMUX_IDE_NO_DAEMON_UPGRADE=1`.

The separate native alpha also recovers terminal streams after pane splits. Existing tmux sessions are preserved.

## 2.9.6

- Drop Intel macOS (darwin-x64) support: no bundled tmux or compiled app runtime is published for Intel Macs, and the installer refuses them. Apple Silicon macOS and glibc Linux x64/ARM64 remain supported.
- Preserve terminal delivery order and public workspace identity while controllers disconnect or runtimes change.
- Authorize pane resizing against current tmux layout and ownership, including guarded native split resizing.
- Share Home and machine discovery between the terminal and native clients, with polling and subscription fixes that avoid starving pending observations.
- Improve empty-server session discovery and exact-agent admission without replacing existing tmux sessions.
- Retire the former web/Electron clients and keep their shared test fixtures independent of renderer packages.
- Include the separate, opt-in GPUI macOS alpha source and distribution tooling in the repository; the native app remains outside the npm runtime package.

Existing tmux sessions are preserved. The native alpha is distributed separately; installing the CLI does not install or update that app.

## 2.9.5

- Preserve native tmux session names containing spaces by assigning separate internal workspace IDs, preventing one discovered session from blocking the terminal catalog.
- Skip dependency lifecycle scripts during staged installation; activate and verify the installation before the supported postinstall step.

- Keep generated pane-name metadata out of terminal identity proofs so it cannot reject an otherwise valid session.
- Preserve tmux control reply ordering across pane output and drain cancelled snapshot collectors before reusing a connection.
- Preserve Unicode code points when splitting terminal paste input.
- Rebuild retained terminal surfaces after interrupted drawing so consumed damage is repainted on retry.
- Resolve bundled tmux for ordinary CLI commands when system tmux is absent from PATH.
- Retire predecessor resources after failed terminal reseeding and preserve rejected recovery-input warnings.

## 2.9.4

- The installer enables Claude Code agent teams when Claude Code is installed: it adds `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` and `teammateMode: "auto"` to `~/.claude/settings.json` only when missing, keeps a one-time backup, never overrides an explicit opt-out, and never rewrites invalid JSON. Opt out with `--no-claude-agent-teams` or `TMUX_IDE_NO_CLAUDE_AGENT_TEAMS=1`; a failure in this step never fails the install.
- Add `tmux-ide integration agent-teams enable|disable|status [--json]` to check or change the setting later.
- Correct CLI help for `restore --resume-agents` (Claude Code, Codex, opencode, Cursor and Copilot) and `sidebar-toggle` (the tmux chrome sidebar).
- Refresh the package description, keywords and homepage (https://tmux-ide.com).

Existing tmux sessions are preserved. npm installs do not change Claude Code settings.

## 2.9.3

- Recover SSH connections after daemon replacement and apply saved-machine edits in the running app, with clearer connection errors and lifecycle logs.
- Preserve supervised daemon ownership through restart and update, including interrupted or failed launcher recovery.
- Repair managed-window resizing and reject conflicting linked-window control with actionable recovery guidance.
- Fix duplicate link-event handling, stale agent completion identity, and silent interaction-observer loss.
- Improve the managed installer, update, rollback, and uninstall paths, including failed-download preservation and prefixes containing spaces.
- Use https://tmux-ide.com as the canonical website and installation entry point.
- Remove the retired experimental React web client and contributor test files from the published runtime package.

Existing tmux sessions are preserved. Performance budgets remain unchanged; this release does not claim native performance parity. Physical terminal-emulator modifier handling remains a separate manual qualification item.

## 2.9.2

- Promote the terminal-first Home and Terminals experience to the stable channel.
- Require tmux 3.7 or newer for clients and running servers; bundle 3.7c and preserve older servers for explicit migration.
- Bring local and SSH-connected agents together with consistent names, team groups, and pane activity.
- Ship shared dialogs, command search, keyboard controls, light/dark themes, and optional automatic contrast correction enabled by default.
- Support scoped CLI/MCP pane reads and sends, with named interactions where attribution is verified. Raw tmux observation remains experimental and opt-in.
- Add a user-owned one-command installer with a private Node runtime, bundled tmux, verified TUI downloads, and staged upgrades.
- Package and qualify native tmux for macOS and Linux on ARM64/x64. Linux bundles use the Ubuntu 24.04 baseline.

This release covers Home and Terminals; experimental web and desktop surfaces remain outside the stable product scope. Existing tmux servers are preserved. Claude owns its team orchestration; in-process teammates are not separate panes. Performance qualification limits documented in beta.46 remain applicable.

## 2.9.0-beta.50

- Keep the resize guide visible throughout continuous drags while confirmed tmux layouts arrive.
- Avoid invalidating session inventory for geometry-only layout changes, reducing avoidable pauses during resizing.
- Preserve identity fences for membership, zoom, and structural changes.

## 2.9.0-beta.49

- Carry verified native Claude teammate names and team membership into Home and the sidebar through a read-only adapter.
- Add `team assign %PANE "Team name"` and `team unassign %PANE` for mixed-harness groups, with explicit tmux socket selection.
- Keep team members together in Home and the sidebar, share their team context labels, and include team names in Home search.
- Preserve manual pane names and explicit group assignments over discovered defaults. Grouped support terminals remain custom terminals.
- Keep memberships scoped to a machine/server and invalidate explicit assignments when the pane process is replaced.

Claude retains orchestration ownership. Logical leads and in-process teammates are not guessed into separate panes. Cross-machine team groups and a graphical team-management dialog are not included. Existing beta.46 platform qualification limits remain applicable.

## 2.9.0-beta.48

- Use cohesive agent names across pane headers, the sidebar, Home and agent details, while preserving explicit manual aliases.
- Recognize native Claude split-pane teammate names through read-only team metadata matched to the live pane process. Removed or unknown metadata falls back to normal pane naming.
- Add Commands → New agent… to create independently named Claude Code or Codex agents in the selected local or remote workspace.
- Keep agent names separate from changing activity and status labels.

Claude team naming does not create native teammates or implement cross-harness team orchestration. In-process teammates share their lead's terminal. Existing beta.46 platform qualification limits remain applicable.

## 2.9.0-beta.47

- Keep pane headers and Home indicators quiet while you type: unknown tmux command observations remain in activity history instead of displacing named interactions.
- Show one brief, attributed interaction between panes; repeated reads reuse the indicator and viewer or same-pane activity stays out of chrome.
- Resolve the invoking pane automatically for CLI and MCP reads/sends when `source` is omitted. Reservations return the resolved intent for safe, unchanged execution and retries; explicit `source: null` keeps the caller unidentified.
- Resolve reader names across sessions using scoped fleet identities, and reject stale source credentials instead of guessing an identity.
- Fix a stale bundled-tmux test mock uncovered by the full check.

External desktop clients without a verified tmux pane still remain unidentified; external-client registration is not included. Native observation remains opt-in, and the beta.46 platform qualification limits still apply.

## 2.9.0-beta.46

- Add a shared automation API for scoped pane discovery, reads, sends, operation status and interaction history, with CLI and stdio MCP adapters and a packageable SDK.
- Preserve server generations and pane lifetimes across multi-server activity, and correlate cooperative operations with observed evidence without duplicate interactions.
- Keep unknown actors, incomplete observation coverage and uncertain outcomes explicit; retries reuse operation handles rather than blindly resending input.
- Add opt-in native interaction observation with bounded metadata and batched drains. Native observation remains off by default and does not replace running tmux servers.
- Bundle matching terminal descriptions with native tmux and select them for managed launches, fixing attachment failures on machines without the original build host's terminfo database.

This beta prioritizes Apple Silicon and Linux ARM qualification. Intel Mac performance qualification remains incomplete; Linux Intel metadata-tail latency exceeded the original 50 ms target (about 55–58 ms). Spark's terminal-resource functional assertions passed, but its full fixture retains a process-exit observation failure; exact container cleanup was confirmed. Stock viewer input can appear as an unknown command observation, without identifying it as another agent's action.

## 2.9.0-beta.45

- Unify agent and interaction status presentation across pane headers, Home and the sidebar, with explicit unknown and unavailable states.
- Show pending reads and input separately from observed interactions; name verified actors and keep receipt details available without implying message comprehension.
- Share delayed, reduced-motion-aware interaction animation and preserve urgent agent states in compact rows.
- Add explicit Back to live and Restore controls for scrollback and expanded panes while preserving terminal geometry.
- Scope interaction feedback to its daemon and session, and isolate Details dialogs from terminal input.

## 2.9.0-beta.44

- Group agents across machines in one sidebar section, with shared rows and quiet machine/session context. Keep separate destinations for agents in the same session.
- Refresh Home with a flat agent list, search accent rail, Quick actions, and a dismissible tip. Compact layouts preserve agent navigation.
- Simplify Home/Terminals tabs with clearer shortcuts and stable attention spacing. Reuse shared input surfaces in dialogs.
- Keep unavailable agents explicit and prevent navigation to stale panes.

## 2.9.0-beta.41

- Working sessions appear above machine discovery, with shared two-line session rows, machine/server context, and consistent status icons. Tab switches sidebar keyboard sections.
- Background sessions show new results after an observed agent completion. Successful opening acknowledges the result; unavailable activity coverage remains explicit.
- Using tmux-ide is discoverable through Commands. Help, shortcuts and What's new form a reversible navigation cycle, with Home activity filters included in shortcut help.
- Add a development gallery of production components, shared design-contract checks, and updated contributor/native-dependency guidance.

## 2.9.0-beta.35

- F10 toggles the sidebar, with the shortcut shown in Commands and keyboard help.
- The footer Commands button has a distinct surface and high-contrast F5 keycap.
- Shift-click opens links on release; Shift-drag selects and copies without opening them. Ctrl-click remains supported.
- Direct Ghostty sessions request Shift mouse reporting while the TUI is active, without changing global settings.

## 2.9.0-beta.34

- Fix stale or duplicated-looking rows while scrolling Claude Code and other applications that split synchronized redraws across multiple output chunks. All changed rows are retained until the redraw is published.

## 2.9.0-beta.33

- Working agents now have animated indicators across Home, sidebars, and pane headers. Done, blocked, and idle agents have distinct static indicators alongside their status labels.
- Agent animations share one clock, stop for stale observations, and respect reduced motion. Terminal contents remain retained during animation.

## 2.9.0-beta.7

### OpenTUI beta

- The installable beta is intentionally cut to Home and Terminals: ordinary
  tmux discovery/control, pane and window chrome, and textual agent states.
  The web client and optional legacy/experimental surfaces are deferred.
- `tmux-ide app` now acquires a matching macOS/Linux OpenTUI runtime on first
  launch, verifies bounded downloads against version/platform/commit-bound
  SHA-256 manifests, and gives an actionable retry command on failure.
- Agent state is readable without color: `IDLE`, `WORKING`, `BLOCKED`, `DONE`,
  `FAILED`, and `UNKNOWN` appear in sidebar, window, and pane chrome.
- The minimal F5 command palette provides Home/Terminals navigation, pane
  splitting, and confirmed pane close. `Ctrl+O` cycles panes, `Ctrl+T` cycles
  windows, and hosted `Ctrl+Q` puts the app away without destroying it.
- Beta publication uses the npm `beta` dist-tag and leaves the stable Homebrew
  formula untouched. Stable releases retain their full gate and notifier.

### Changed

- Consolidated OpenTUI keyboard handling behind one root-owned ingress and semantic component router, removing the distributed listener pattern that could trigger MaxListeners warnings.
- Deleted the retired 9,000-line OpenTUI root and its parallel authority, terminal adapter, and workspace handoff implementations.
- Rebuilt the marketing and documentation surface around the actual 2.9 release cut. The non-shipping browser TUI demo and obsolete release-tour pages are no longer part of the site.
- Replaced the legacy `/tmp`-file performance taps with shared, demand-only OpenTUI and web HUD telemetry plus a deterministic multi-client SessionRuntime qualification gate.

### Fixed

- Global npm installs no longer mistake packaged `.tsx` files for a development checkout when Bun is present; every direct TUI surface now acquires and verifies the matching compiled runtime automatically.
- The npm payload now excludes development scripts, declarations, and OpenTUI build-only dependencies, reducing a clean install from 137 packages to 33 and removing its deprecated Glob warning and reported production vulnerabilities.
- The legacy `tmux-ide server` compatibility surface is explicitly deprecated and restricted to loopback instead of listening on every network interface.
- Terminal window tabs and the add-window button now own their OpenTUI mouse input directly, switch through each window's canonical activation pane, and show immediate optimistic selection while daemon-owned tmux state reconciles.
- Standalone TUI binaries now embed OpenTUI's Tree-sitter worker and WebAssembly runtime, so `tmux-ide show` renders Markdown without leaking `/$bunfs/root/parser.worker.ts` errors into terminal panes.
- Chrome-updater pane snapshots now skip raw shells and carry short-lived, one-use daemon-owner proofs, preventing tmux-ide's own two-second status scan from producing permanent READ chrome or competing with terminal input; genuine external and agent reads remain visible.

## 2.7.0

The unified app release: `tmux-ide app` is now a real terminal IDE over your fleet — panes feel native, agents are visible at a glance, and you can start it anywhere.

### Added

- **The unified app** (`tmux-ide app [session]`) — a full-screen IDE via tmux control mode: tmux keeps owning PTYs/layout/persistence, the app renders. Surfaces: Home cockpit, live Terminal, native file editor (^s/^z, click-cursor), diff viewer, command palette (F5)
- **Start it anywhere** — `tmux-ide app` works from any folder with no tmux server running; the home screen greets first-run users with a plain-language welcome and **Open folder…**: a real filesystem picker that opens your project in a terminal workspace, with optional "remember as project" and layout setup. Recently opened folders one click away. The optional `app.frontDoor` config flag makes bare `tmux-ide` launch the app
- **Agents at a glance** — a sidebar agents section lists every agent across your fleet (blocked first) and clicking one jumps straight to its pane; agent panes wear a status chip ("● claude", blocked shows bold red with age); the focused pane gets an accent hairline border; `team --json` now carries per-pane agent entries
- **Settings without JSON** — every setting is a palette command (F5 → "settings"): accent theme with live preview, notifications with quiet hours, update cadence, crash restore, a keybinding viewer, and a guarded reset. Changes persist atomically and say where they land
- **Select & copy inside agent panes** — right-click → "Select text…" (or shift+drag where your terminal passes it) pauses mouse forwarding so you can select and copy from claude/vim/htop panes; wheel scrolls history while selecting
- **Size honesty with co-attached terminals** — when another terminal sizes the shared window, the app centers the view and says so; palette → "Resize to fit this window" reclaims it, and detaching always leaves your other terminal's size intact
- **Mouse-native everywhere** — hover feedback, right-click context menus (pane/window/session verbs, layouts, synchronize-panes), border-drag resize, drag-select with SSH-transparent OSC52 copy, scrollbars, clickable buttons
- **Mouse-complete navigation** — the palette is fully mouse-driven (hover, wheel, click-to-run, click-outside dismiss); the home screen launches registered projects and creates named sessions by click; every sidebar/tab-bar affordance is clickable, keyboard twins preserved
- **Scrollback search** (`/`), paste-buffer picker, zoom fast-paths, pane ops and layout presets
- **Hardware cursor** — the focused pane drives the real terminal cursor: shape, blink, and hide/show follow the application (vim/claude behave natively); unfocused panes show a quiet marker
- **Per-platform TUI release binaries** with download-on-demand, so the app runs without a dev checkout
- Notification polish: dedupe, quiet hours, richer banners
- Agent-detection breadth: 6 more screen manifests, detection confidence surfaced
- Perf harness (`scripts/perf-mirror.mjs`) with env-gated taps measuring the full input→echo→paint path

### Changed

- **~20× faster pane rendering** — pane content blits xterm cell data straight into framebuffer typed arrays, incrementally: only changed rows repaint (an exact shadow compare, no hashes), scrolls take a shift fast path, quiet panes cost zero. Opt out one release with `TMUX_IDE_FB_PANES=0`
- **Input latency tail cut ~65%** — keystrokes are fire-and-forget and coalesced instead of awaiting a control-mode reply per key; parser writes are ack-paced so floods never stall input
- Paste is chunked at the measured tmux parser sweet spot (256B): 100KB pastes land byte-perfect in ~0.3s
- Scrollback seeding on attach deepened 300 → 2000 lines
- OpenTUI 0.1.88 → 0.4.3
- Blink attribute passes through to the host terminal

### Fixed

- Clicking the Files tab no longer starts a phantom sidebar drag (tab-bar row excluded from the boundary-drag check)
- A lone keystroke echo can no longer miss its paint frame (dirty state re-arms when bytes are parsed, not when they're queued)
- Seed content mojibake: latin1 reply bytes were fed to the VT parser as text
- npm installs get the full TUI (sources shipped, workspaces linked)

## 2.1.3

### Added

- **Full workspace scaffolding** — `tmux-ide init` now creates library stubs (architecture.md, learnings.md), validation contract template, and AGENTS.md for all agent-team and missions templates
- **Launch-time scaffolding** — `ensureTaskDocs()` creates library and validation stubs on first orchestrator launch for projects set up before this fix
- **Expanded lead agent prompt** — milestones, validation contracts, knowledge library, and `--fulfills` flag now included in the master agent startup prompt
- **General-worker skill fallback** — agents without a specific skill now receive the general-worker role context in dispatch prompts
- **Post-completion flow in skills** — all skills now explain what happens after task done (orchestrator notification, hooks, auto-dispatch)
- **Validation awareness in worker skills** — frontend and backend skills now reference the validation contract and knowledge library

### Fixed

- **Orphaned daemon cleanup** — `stop` and `launch` now kill ALL daemon processes for the session (by name matching), preventing zombie processes from holding the port
- **Daemon health check timeout** — `waitForDaemon()` fetch calls now have explicit 1s timeout to prevent indefinite blocking
- **Activity feed noise** — heartbeat events filtered from dashboard activity feed
- **Activity feed time column** — widened from 8ch to 10ch for readability

### Removed

- **Raw idle notifications** — monitor loop no longer sends `Agent "X" is now idle` to the Lead; orchestrator completion handler provides better context

## 2.1.0

### Added

- **Unified startup** — dashboard served from command center as pre-built static export; single process, single port
- **Daemon health-check gate** — launch polls `/health` before attaching to verify daemon is ready
- **Service recovery on re-attach** — dead daemons auto-restarted when re-attaching to existing sessions
- **Multi-session port sharing** — subsequent sessions detect and reuse an existing command center instead of failing silently
- **Static file middleware** — Hono serves dashboard with SPA fallback, MIME types, and immutable cache headers for hashed assets
- **Dashboard ships with npm** — `dashboard/out/` included in package via `prepublishOnly` build step

### Removed

- **Separate dashboard process** — `startDashboard()`, `stopDashboard()`, dashboard PID tracking all removed
- **`pnpm dev` runtime dependency** — dashboard no longer requires Next.js dev server at runtime

### Fixed

- **Flaky orchestrator tests** — `isAtAgentPrompt()` now uses mockable `captureLastLine()` instead of direct `execFileSync("tmux")` which leaked host tmux state into tests

## 2.0.0

### Added

- **Mission lifecycle** — autonomous pipeline: planning → active → validating → complete
- **Milestones** — sequential execution phases with automatic gating and progression
- **Validation contracts** — assertion-based verification with independent validator dispatch
- **Auto-remediation** — failed assertions auto-create remediation tasks
- **Skill-based dispatch** — match task specialty to agent capabilities via findBestAgent()
- **Rich dispatch prompts** — mission/milestone/AGENTS.md/skill/library context injection
- **Knowledge library** — auto-appended learnings, architecture docs, tag-matched references
- **Researcher agent** — continuous internal auditing with configurable triggers
- **Metrics engine** — session/task/agent/mission telemetry with timeline sampling
- **Metrics CLI** — `tmux-ide metrics`, `metrics agents`, `metrics eval`, `metrics history`
- **Web dashboard metrics panel** — KPIs, milestone timeline, agent utilization, validation
- **Coverage invariant** — assertion coverage enforcement with `validate coverage` command
- **Built-in skills** — 5 templates (general-worker, frontend, backend, reviewer, researcher)
- **Blocked assertion status** — assertions can be marked blocked with blockedBy reason
- **File-based send** — long messages written to dispatch files to avoid paste-mode
- **Dispatch file cleanup** — stale files removed on daemon startup
- **Services registry** — centralized commands/ports/healthchecks in ide.yml
- **Mission-level PR** — auto-creates PR on mission completion via createMissionPr()
- **Agent idle notifications** — master pane notified on busy→idle transitions
- **CLI commands** — mission create/plan-complete/status, milestone CRUD, validate assert/coverage, skill list/show/create/validate, research status/trigger, metrics subcommands
- **Command center API** — milestones, validation, skills, mission, metrics endpoints
- **Agent detection** — prefix matching for codex (codex-aarch64-a etc.)
- **Event types** — milestone_validating, milestone_complete, validation_dispatch, remediation, validation_failed, planning, mission_complete, discovered_issue, research_dispatch, research_finding, agent_heartbeat, session_start, session_end

### Changed

- `dispatch_mode` now accepts `"missions"` in addition to `"tasks"` and `"goals"`
- `buildTaskPrompt()` generates structured multi-section prompts with markdown headers
- `buildGoalPrompt()` includes milestone context and AGENTS.md
- `checkMilestoneCompletion()` routes through validation when contract exists
- `detectCompletions()` includes durationMs and structured handoff (salientSummary, discoveredIssues)
- `loadSkills()` merges project and personal (~/.tmux-ide/skills/) directories
- `init` scaffolds skills directory and AGENTS.md template for missions mode
- `inspect` output includes skills, pane→skill mapping, and unresolved references
- `doctor` checks pane skill references

### Removed

- **Git worktree isolation** — agents work in the project directory
- `task.branch` field removed from Task interface
- `worktree_root` and `cleanup_on_done` config options removed
- `src/lib/worktree.ts` and its tests deleted

### Fixed

- Unified slugify (consistent 40-char limit)
- Goal prompt newlines preserved
- Theme customization in widget createTheme()
- Config mutation validation (Zod re-validation after mutations)
- Dependency cycle detection in task creation
- PR creation failures surfaced in JSON output
- Event type enums aligned between domain schema and event-log
- PaneInfoSchemaZ role enum matches ide-config PaneSchema
- Library write failures wrapped in try-catch (don't crash task completion)
- Stale task.branch references removed from dashboard and TUI widgets

## 1.1.0

### Added

- `inspect` command for resolved config and runtime state
- detection reasoning in human and JSON output
- targeted CLI hardening tests for error handling and edge cases
- docs build validation in the release workflow
- contributor, release, and security project documentation

### Changed

- centralized tmux session state handling for several lifecycle commands
- improved config mutation validation and error reporting
- tightened npm packaging and CI coverage
- limited Claude integration postinstall changes to global installs with existing Claude config

### Fixed

- `inspect` now reports invalid config state instead of crashing on malformed pane arrays
- `restart --json` now preserves structured launch errors
- launch logic now uses returned tmux pane IDs instead of assuming sequential numbering
