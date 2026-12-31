const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { IndexFlatL2 } = require('faiss-node');
const { loadVectorIndex, saveVectorIndex } = require('../src/vector-index');

test('loads legacy FAISS labels and keeps their order in the new checkpoint', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'afterlink-faiss-test-'));
  context.after(() => fs.rm(directory, { recursive: true, force: true }));
  assert.equal(await loadVectorIndex(directory), null);

  const index = new IndexFlatL2(2);
  index.add([0, 1, 1, 0]);
  index.write(path.join(directory, 'faiss.index'));
  const metadata = { category: 'documentation', version: '2.1.0', difficulty: 'beginner' };
  const entries = [
    ['record-a', { pageContent: 'First\nFirst body', metadata: { ...metadata, id: 'a', title: 'First' } }],
    ['record-b', { pageContent: 'Second\nSecond body', metadata: { ...metadata, id: 'b', title: 'Second' } }],
  ];
  await fs.writeFile(path.join(directory, 'docstore.json'), JSON.stringify([
    entries, { 0: 'record-b', 1: 'record-a' },
  ]));

  const legacy = await loadVectorIndex(directory);
  assert.deepEqual(legacy.documents.map(doc => [doc.id, doc.content]), [['b', 'Second body'], ['a', 'First body']]);
  await saveVectorIndex(directory, legacy.index, legacy.documents);
  await fs.unlink(path.join(directory, 'docstore.json'));

  const restored = await loadVectorIndex(directory);
  const { labels, distances } = restored.index.search([1, 0], 2);
  assert.deepEqual(restored.documents, legacy.documents);
  assert.deepEqual(labels.map(label => restored.documents[label].id), ['a', 'b']);
  assert.deepEqual(distances, [0, 2]);
});
