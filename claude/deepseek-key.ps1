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
# Read it back from the registry rather than $env: -- a Claude Code process only
# inherits the environment it was launched with, so setting or editing the variable
# after launch leaves the helper printing nothing and failing until every parent
# process is restarted. GetEnvironmentVariable(...,'User') always reads the live value.
$key = $env:DEEPSEEK_API_KEY
if (-not $key) { $key = [Environment]::GetEnvironmentVariable('DEEPSEEK_API_KEY', 'User') }
[Console]::Out.Write($key)
