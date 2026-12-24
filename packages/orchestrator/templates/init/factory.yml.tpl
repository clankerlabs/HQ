# The fleet file: the repositories this host runs for each engineer, and who may hold one.
# Every key: %%docsUrl%%fleet/
# yaml-language-server: $schema=%%schemaUrl%%
version: 1
%%?host%%host: %%host%%
pod: # one pod per engineer: a container per repository with a dev-container file, one name, one address
  default: %%default%% # the repository a fresh pod shows first
repos: # each `ref` is a branch, resolved at every sync, or a 40-character commit
%%repos%%
