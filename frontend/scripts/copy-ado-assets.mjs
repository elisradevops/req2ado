import { access, copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicLibDir = path.join(rootDir, 'public', 'lib');
const nodeModules = path.join(rootDir, 'node_modules');

async function exists(candidate) {
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function copy(label, fromCandidates, toPath) {
  let src = null;
  for (const candidate of fromCandidates) {
    if (await exists(candidate)) {
      src = candidate;
      break;
    }
  }
  if (!src) {
    throw new Error(`Missing ${label}. Install azure-devops-extension-sdk, requirejs, and tslib first. Tried: ${fromCandidates.join(', ')}`);
  }
  await mkdir(path.dirname(toPath), { recursive: true });
  await copyFile(src, toPath);
}

await mkdir(publicLibDir, { recursive: true });

await copy(
  'RequireJS',
  [path.join(nodeModules, 'requirejs', 'require.js')],
  path.join(publicLibDir, 'require.js'),
);

await copy(
  'Azure DevOps SDK',
  [
    path.join(nodeModules, 'azure-devops-extension-sdk', 'SDK.js'),
    path.join(nodeModules, 'azure-devops-extension-sdk', 'lib', 'SDK.js'),
    path.join(nodeModules, 'azure-devops-extension-sdk', 'dist', 'SDK.js'),
  ],
  path.join(publicLibDir, 'SDK.js'),
);

await copy(
  'Azure DevOps XDM',
  [
    path.join(nodeModules, 'azure-devops-extension-sdk', 'XDM.js'),
    path.join(nodeModules, 'azure-devops-extension-sdk', 'lib', 'XDM.js'),
    path.join(nodeModules, 'azure-devops-extension-sdk', 'dist', 'XDM.js'),
  ],
  path.join(publicLibDir, 'XDM.js'),
);

await copy(
  'tslib',
  [path.join(nodeModules, 'tslib', 'tslib.js')],
  path.join(publicLibDir, 'tslib.js'),
);

console.log('ADO extension runtime assets copied into public/lib.');
