const {readFileSync, realpathSync} = require('node:fs');
const {basename, relative, resolve, sep} = require('node:path');
const {parse} = require('dotenv');

function assertPrivateConfigPath(root, file) {
  const location = relative(realpathSync(root), realpathSync(file));
  const servedFolders = ['public', 'dist', 'uploads', 'model3d', 'icon-category'];
  if (servedFolders.includes(location.split(sep)[0].toLowerCase())) {
    throw new Error('Store deployment configuration outside directories served over HTTP');
  }
}

function readProjectEnvironment(root, env = process.env) {
  const file = resolve(root, env.EMAP_ENV_FILE || '.env');
  if (!/^\.env(?:\.[a-z0-9_-]+)*$/i.test(basename(file))) {
    throw new Error('EMAP_ENV_FILE must point to a private .env file');
  }
  let source;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && !env.EMAP_ENV_FILE) return env;
    throw new Error('Unable to read EMAP_ENV_FILE', {cause: error});
  }
  assertPrivateConfigPath(root, file);
  return {...parse(source), ...env};
}

function readPortalSecrets(root, env = process.env) {
  const profile = readProjectEnvironment(root, env);
  const secrets = {};
  for (const name of ['PORTAL_DB_PASSWORD', 'PORTAL_JWT_SECRET']) {
    if (profile[name]) secrets[name] = profile[name];
  }
  return secrets;
}

exports.readPortalSecrets = readPortalSecrets;
exports.assertPrivateConfigPath = assertPrivateConfigPath;
exports.readProjectEnvironment = readProjectEnvironment;
