{
  // What a developer container of this repository is. Standard fields describe
  // the container; what the standard cannot say goes under customizations.orchestrator.
  // Every key: %%docsUrl%%devcontainer/
  "image": "%%baseImage%%",
  "forwardPorts": %%forwardPorts%%,
  "portsAttributes": %%portsAttributes%%,
  "customizations": {
    "orchestrator": {
      "$schema": "%%schemaUrl%%",
      "engine": "%%engineRange%%",
      "repo": { "name": "%%name%%" },
%%?postgres%%      "services": { "postgres": {} },
      "ports": %%ports%%
    }
  }
}
