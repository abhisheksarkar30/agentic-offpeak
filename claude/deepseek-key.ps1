# apiKeyHelper for the DeepSeek provider.
#
# Claude Code runs this through the system shell and takes stdout as the credential,
# so print the key and nothing else -- since Claude Code 2.1.227 a banner or a log
# line printed alongside it makes the helper fail. [Console]::Out.Write is used
# rather than Write-Output to avoid the trailing newline.
#
# Printing nothing (variable unset) is treated as a helper *failure*, which surfaces
# as "Your apiKeyHelper script is failing" instead of a silent 401. That is deliberate.
#
# The key lives only in the DEEPSEEK_API_KEY user environment variable; no config
# file on this machine holds it. See agentic-ai-artifacts/README.md.
#
# Read it back from the registry first, not $env: -- a Claude Code process only
# inherits the environment it was launched with, so setting or editing the variable
# after launch leaves $env: stale (or empty) until every parent process is restarted.
# GetEnvironmentVariable(...,'User') always reads the live value, so an edited key
# takes effect without a restart. $env: is only a fallback for a value that is not
# stored in the User scope.
$key = [Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', 'User')
if (-not $key) { $key = $env:DEEPSEEK_API_KEY }
[Console]::Out.Write($key)
