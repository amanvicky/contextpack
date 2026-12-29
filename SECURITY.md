# Security

ContextPack reads public GitHub repos in your browser, or a local folder via
the CLI. It never asks for tokens or credentials, and fetched code is rendered
as text, never executed.

Two things to keep in mind:

- A context pack contains real source code. If you build one from a private
  local repo, treat the exported pack like the code itself before pasting it
  into a third-party tool.
- Report vulnerabilities privately through GitHub's private vulnerability
  reporting on this repo instead of opening a public issue. Do not attach
  private source code or credentials to a report.
