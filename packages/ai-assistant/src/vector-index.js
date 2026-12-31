const fs = require('node:fs/promises');
const path = require('node:path');

const checkpointName = 'index.json';

async function loadVectorIndex(directory) {
  let checkpoint;
  try {
    checkpoint = JSON.parse(await fs.readFile(path.join(directory, checkpointName), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (checkpoint) {
    const { IndexFlatL2 } = require('faiss-node');
    const index = IndexFlatL2.fromBuffer(Buffer.from(checkpoint.index, 'base64'));
    const { documents } = checkpoint;
    if (!Array.isArray(documents) || documents.length !== index.ntotal()) {
      throw new Error('FAISS index and document count differ');
    }
    return { index, documents };
  }

  // Older assistant versions stored FAISS data and label-to-document mappings separately.
  let store;
  try {
    store = JSON.parse(await fs.readFile(path.join(directory, 'docstore.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  const { IndexFlatL2 } = require('faiss-node');
  const index = IndexFlatL2.read(path.join(directory, 'faiss.index'));
  const [entries, labels] = store;
  const docsById = new Map(entries);
  const documents = Array.from({ length: index.ntotal() }, (_, label) => {
    const { pageContent, metadata } = docsById.get(labels[label]);
    const { id, title, category, version, difficulty } = metadata;
    return {
      id,
      title,
      content: pageContent.slice(title.length + 1),
      metadata: { category, version, difficulty },
    };
  });
  return { index, documents };
}

async function saveVectorIndex(directory, index, documents) {
  await fs.mkdir(directory, { recursive: true });
  const temporary = await fs.mkdtemp(path.join(directory, '.pending-'));
  try {
    const stagedFile = path.join(temporary, checkpointName);
    await fs.writeFile(stagedFile, JSON.stringify({ index: index.toBuffer().toString('base64'), documents }));
    await fs.rename(stagedFile, path.join(directory, checkpointName));
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

module.exports = { loadVectorIndex, saveVectorIndex };
