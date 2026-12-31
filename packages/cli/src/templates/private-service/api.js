const { readFileSync } = require('node:fs');
const { Client } = require('@afterlink/client');

async function submitJob({ url, token, ca, jobId }) {
  if (!url || new URL(url).protocol !== 'afterlinks:') {
    throw new Error('AFTERLINK_URL must use afterlinks://');
  }
  if (!token) throw new Error('An AfterLink service token is required');

  const client = new Client(url, { auth: token, tls: { ca }, timeout: 5000 });
  let receiveEvent;
  let timer;
  const event = new Promise((resolve) => { receiveEvent = resolve; });

  try {
    await client.connect();
    await client.subscribe('job.completed', (message) => {
      if (message.jobId === jobId) receiveEvent(message);
    });
    const response = await client.request('job.submit', { jobId });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('No completion event received')), 5000);
    });
    return { response, event: await Promise.race([event, timeout]) };
  } finally {
    clearTimeout(timer);
    await client.disconnect();
  }
}

if (require.main === module) {
  submitJob({
    url: process.env.AFTERLINK_URL,
    token: process.env.AFTERLINK_TOKEN,
    ca: process.env.AFTERLINK_CA_FILE ? readFileSync(process.env.AFTERLINK_CA_FILE) : undefined,
    jobId: process.argv[2] || require('node:crypto').randomUUID(),
  }).then(({ response, event }) => {
    console.log('Response', response);
    console.log('Event', event);
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { submitJob };
