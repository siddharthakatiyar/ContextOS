import fs from 'node:fs';

const sbom = JSON.parse(fs.readFileSync(0, 'utf8'));
const grammars = JSON.parse(
  fs.readFileSync(new URL('../grammars/manifest.json', import.meta.url), 'utf8')
);
// npm derives the root display name from the checkout directory.
const component = sbom.metadata.component;
component.name = 'ContextOS';
const root = sbom.dependencies.find(({ ref }) => ref === component['bom-ref']);
for (const { language, upstream, commit, sha256, license } of grammars) {
  const name = `tree-sitter-${language}`;
  const ref = `grammar:${name}@${commit}`;
  sbom.components.push({
    'bom-ref': ref,
    type: 'library',
    name,
    version: commit,
    scope: 'required',
    hashes: [{ alg: 'SHA-256', content: sha256 }],
    licenses: [{ license: { id: license } }],
    externalReferences: [{ type: 'vcs', url: `${upstream}/tree/${commit}` }]
  });
  root.dependsOn.push(ref);
  sbom.dependencies.push({ ref, dependsOn: [] });
}
process.stdout.write(JSON.stringify(sbom, null, 2) + '\n');
