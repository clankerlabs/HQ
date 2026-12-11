{
  "name": "%%unit%%",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "check:types": "tsc --noEmit -p tsconfig.json"
  },
  "dependencies": {
    "@clankerlabs/common": "git+https://github.com/%%engineRepo%%.git#%%ref%%&path:packages/common"
  }
}
