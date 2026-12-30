# @tmux-ide/presentation

Renderer-neutral PaneFrame presentation policy and the Home agent list. This
package owns semantic models and action-state precedence. It deliberately does not import daemon runtime,
Electron, xterm, DOM globals, or OpenTUI.

Host-specific rendering remains thin:

- `pane-frame/web` binds the shared model to Solid DOM.
- terminal transport, authority, and framebuffer state stay outside this package.
