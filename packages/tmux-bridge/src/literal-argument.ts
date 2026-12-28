/**
 * Text as one argument of a tmux client. A `;` that ends an argument ends the
 * command for tmux, and is gone; `\\;` at the end is a `;` to it. For arguments
 * given to the tmux program only: a command line that tmux parses has quotes.
 */
export function literalArgument(text: string): string {
  return text.endsWith(";") ? `${text.slice(0, -1)}\\;` : text;
}
