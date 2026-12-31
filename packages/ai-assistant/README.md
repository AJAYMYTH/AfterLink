# @ajaymyth/ai-assistant

The chat command searches AfterLink documentation, examples, and source code on your machine. It combines Transformers.js embeddings, FAISS vector search, BM25 keyword search, and a cross-encoder reranker.

The package also includes a separate custom multilayer perceptron trainer for experimenting with the documentation dataset.

---

## Optional MLP trainer architecture

* **Input Layer**: Vector size equal to vocabulary size (default: 800 most frequent tokens across the codebase). Evaluated using normalized bag-of-words.
* **Hidden Layer**: 64 neurons utilizing the ReLU (Rectified Linear Unit) activation function.
* **Output Layer**: Dynamic dimension matching the total number of knowledge categories and code blocks parsed (344 endpoints/specifications). Uses the **Softmax** activation function to output clear class probability distributions.
* **Backpropagation Engine**: Employs categorical cross-entropy loss with Stochastic Gradient Descent (SGD) weight updates.
* **Inference Pipeline**: Converts natural language queries into feature vectors using **TF-IDF Inverse Document Frequency (IDF)** scaling, runs the forward propagation pass, and retrieves the most statistically relevant codebase solutions.

---

## Premium Console Micro-Animations

To provide a state-of-the-art interactive coding experience, the CLI terminal features custom physics-based TUI animations:
1. **Sweep Text Shimmer**: A dynamic, looping bright Cyan light sweep that runs across `"🧠 Analyzing query against proprietary neural network..."` during active neural reasoning, cleaning up seamlessly upon completion.
2. **Line-by-Line Dot Matrix Scan**: Phased console printing. Every output block—including code panels, boxes, headers, and resource lists—is first drawn as a sequence of high-contrast dot matrix loading placeholders (`░░░░░░░`) before scanning and revealing the actual formatted, colorized text.

---

## Project Structure

```
packages/ai-assistant/
├── README.md               # User guide & documentation
├── package.json            # Scripts & project manifest
└── src/
    ├── afterlink-knowledge.json  # Ingested codebase database (generated)
    ├── vocabulary.json     # Trained vectorizer terms (generated)
    ├── model-weights.json  # Trained neural network weights (generated)
    ├── neural-net.js       # Forward-pass, Backprop & SGD Neural Network class
    ├── ingest.js           # Extracts text chunks from codebase
    ├── train.js            # Vocabulary compiler and Backprop training loop
    └── chat.js             # Interactive terminal UI executing local inferences and TUI animations
```

---

## 1. Prerequisites & Setup

Use Node.js 20.9 or later. The current chat command retrieves documentation locally with Transformers.js and FAISS. It downloads the embedding and reranking models on first use and reuses the cached models after that.

Install the package developer dependencies:

```bash
pnpm install
```

The assistant can reopen existing `faiss.index` and `docstore.json` files. It saves new indexes in a single checkpoint that keeps the vectors and document labels together.

---

## 2. Indexing documentation and running the optional trainer

To index your codebase and train your proprietary neural network, execute the compilation pipeline:

```bash
# Step 1: Ingest documentation and source code
node packages/ai-assistant/src/ingest.js

# Optional: Train the multilayer perceptron
node packages/ai-assistant/src/train.js
```

During execution of `train.js`, the script will build the vectorizer vocabulary, calculate Inverse Document Frequencies (IDF), initialize the neural network matrices, perform gradient descent, and save the parameters.

---

## 3. Launching the Assistant

Launch the chat command to ask about building applications, troubleshooting bugs, or looking up protocol details.

```bash
node packages/ai-assistant/src/chat.js
```

Type a question such as:
* *"How do I set up a secure AfterLink server with TLS?"*
* *"What is the structure of the 10-byte binary frame header?"*
* *"Explain the Zod schema validation rules."*
