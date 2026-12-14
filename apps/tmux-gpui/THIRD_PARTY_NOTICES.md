# Third-party notices: tmux-ide Mac app

## Chat pane components

The chat pane's view kit (`upstream/crates/tmux-ide-gpui/src/chat_kit/`)
contains code adapted from an MIT-licensed GPUI workspace app.

Source: https://github.com/crabtalk/cydonia, commit `784a8a3`. The adapted
source files and their hashes at that commit are in `chat-provenance.json`.

Files here that contain adapted code, each with a one-line header naming its
source file:

- `upstream/crates/tmux-ide-gpui/src/chat_kit/rows.rs` (the message bubble, from `crates/gui/src/view/kit/bubble.rs`)
- `upstream/crates/tmux-ide-gpui/src/chat_kit/steps.rs` (tool-call rows and their icons, from `crates/gui/src/view/component/transcript.rs`)
- `upstream/crates/tmux-ide-gpui/src/chat_kit/header.rs` (the status row, from `crates/gui/src/view/component/status.rs`)
- `upstream/crates/tmux-ide-gpui/src/chat_kit/composer.rs` (picture paste, the attachment tray and send, from `crates/gui/src/view/component/composer.rs`)
- `upstream/crates/tmux-ide-gpui/src/chat_kit/pane.rs` (tail follow, from `crates/gui/src/view/component/transcript/follow.rs`; paste routing, from `crates/gui/src/view/component/composer.rs`)

```
MIT License

Copyright (c) 2026 clearloop

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
