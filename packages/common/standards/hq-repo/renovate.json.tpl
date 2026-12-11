{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "enabled": false,
  "extends": [
    "config:recommended",
    ":semanticCommits",
    "helpers:pinGitHubActionDigests"
  ],
  "schedule": ["before 6am on monday"],
  "timezone": "UTC",
  "prConcurrentLimit": 5,
  "lockFileMaintenance": {
    "enabled": true
  },
  "packageRules": [
    {
      "description": "One update PR per ecosystem for minor and patch updates.",
      "matchUpdateTypes": ["minor", "patch", "digest"],
      "groupName": "non-major ({{manager}})"
    }
  ]
}
