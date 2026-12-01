# ASPL Plugins

Official plugins for [ASPL](https://github.com/Ihlathi/ASPL) (*AdvantageScope Plugin Loader*).

## Plugin registry

After adding a plugin or changing its manifest metadata, build any generated
runtime files and run `node scripts/build-registry.mjs --write-metadata`.
Commit the resulting `registry.json` with the plugin change. Entries without
a release yet omit `downloadUrl` and `sha256`. Document dependencies hosted
outside this repository in `scripts/external-dependencies.json` as an object
mapping each external plugin ID to its source URL or another explanation of
where the dependency is available.

To release, push a `v*` tag or run the Release plugins workflow with a version
tag. If the tag already exists, the workflow builds from that tag. For a new
tag supplied manually, it builds from the selected ref. The release source
must have the same plugin manifests as `main`. The workflow attaches the plugin
ZIPs and registry to the GitHub release, then publishes the registry to `main`.
