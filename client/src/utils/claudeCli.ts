/**
 * Prefixes a `claude` invocation so it runs on the user's Claude Code login instead of an API key.
 *
 * With `ANTHROPIC_API_KEY` set, Claude Code switches to the key (`auth status` reports
 * `authMethod: "api_key"` and the claude.ai login as "not in use"). Iodine's terminal inherits
 * the server's environment, which often carries that key, so commands run from Iodine (or pasted
 * into the user's shell) would bill the API. The server-side runtime strips the same two variables.
 * Windows shells have no `env -u`, so the command is returned unchanged there.
 */
export function claudeWithoutApiKey(claudeBin = 'claude'): string {
  const isWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent);
  return isWindows ? claudeBin : `env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN ${claudeBin}`;
}
