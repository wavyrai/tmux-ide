# Drawing types

The cell, frame, cursor, pane and image types that `tmux-ide-gpui` paints and
`herdr-client` keeps images by. They are plain data: nothing here is sent or
read over a connection. The daemon's own messages live in `herdr-client`.

They started as Herdr's generation-1 wire declarations. The rest of that
protocol (framing, handshake, messages, surface encodings) was removed because
nothing used it; git history keeps it. See [NOTICE.md](NOTICE.md) for the source
and the license.
