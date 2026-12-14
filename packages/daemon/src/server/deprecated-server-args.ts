/**
 * `tmux-ide server`'s arguments, as `bin/cli.ts` and `standalone.ts` both
 * read them. No runtime imports: the CLI loads this under Bun before it
 * re-executes the server under Node.
 */

/** The flag `tmux-ide server` needs before it starts at all. */
export const ALLOW_DEPRECATED_FLAG = "--allow-deprecated";

export interface DeprecatedServerArgs {
  readonly "allow-deprecated"?: boolean | undefined;
  readonly port?: string | undefined;
}

export function deprecatedServerOptions(values: DeprecatedServerArgs): {
  readonly allowDeprecated: boolean;
  readonly port?: number;
} {
  return {
    allowDeprecated: values["allow-deprecated"] === true,
    ...(values.port ? { port: Number.parseInt(values.port, 10) } : {}),
  };
}

/** The same arguments as `standalone.ts` argv, for the CLI's Node re-exec. */
export function deprecatedServerArgv(values: DeprecatedServerArgs): string[] {
  const options = deprecatedServerOptions(values);
  return [
    ...(options.allowDeprecated ? [ALLOW_DEPRECATED_FLAG] : []),
    ...(options.port !== undefined ? ["--port", String(options.port)] : []),
  ];
}
