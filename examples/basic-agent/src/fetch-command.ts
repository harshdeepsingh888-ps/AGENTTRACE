// The command main.ts prints to fetch the recorded trace, in the syntax of
// the shell it was most likely run from.
//
// In Windows PowerShell, `curl` is an alias of Invoke-WebRequest, which
// rejects curl's -H, and `$AGENTTRACE_API_KEY` is an unset PowerShell
// variable rather than the environment variable. So on Windows the command
// is curl.exe (shipped with Windows 10 and later) with
// $env:AGENTTRACE_API_KEY. Git Bash on Windows sets MSYSTEM and gets the
// POSIX form, as Linux and macOS do.

export function fetchCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32" && !env.MSYSTEM) {
    return `curl.exe -H "Authorization: Bearer $env:AGENTTRACE_API_KEY" ${url}`;
  }
  return `curl -H "Authorization: Bearer $AGENTTRACE_API_KEY" ${url}`;
}
