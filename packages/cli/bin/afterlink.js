#!/usr/bin/env node
const { program } = require('commander');
const { pingCommand } = require('../src/commands/ping');
const { callCommand } = require('../src/commands/call');
const { monitorCommand } = require('../src/commands/monitor');
const { inspectCommand } = require('../src/commands/inspect');
const { upgradeCommand } = require('../src/commands/upgrade');
const { initCommand } = require('../src/commands/init');
const { devCommand } = require('../src/commands/dev');
const { doctorCommand } = require('../src/commands/doctor');
const { mcpCommand } = require('../src/commands/mcp');

program
  .name('afterlink')
  .description('AfterLink CLI — build, test, debug, diagnose, and run MCP servers for AfterLink')
  .version(require('../package.json').version);

program.addCommand(pingCommand);
program.addCommand(callCommand);
program.addCommand(monitorCommand);
program.addCommand(inspectCommand);
program.addCommand(upgradeCommand);
program.addCommand(initCommand);
program.addCommand(devCommand);
program.addCommand(doctorCommand);
program.addCommand(mcpCommand);

program.parse();
