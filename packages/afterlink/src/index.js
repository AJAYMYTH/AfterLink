const core = require('@ajaymyth/core');
const server = require('@ajaymyth/server');
const client = require('@ajaymyth/client');
const app = require('@ajaymyth/app');

let mcp = {};
try {
  mcp = require('@ajaymyth/mcp');
} catch {
  // Optional dependency
}

module.exports = {
  ...core,
  ...server,
  ...client,
  ...app,
  ...mcp,
};
