# Advanced RAG Pipeline

This repository implements an advanced Retrieval-Augmented Generation (RAG) pipeline designed for intelligent document interaction and knowledge retrieval. It features robust document ingestion, semantic chunking, hybrid search, and personalized response generation for user queries.

## Table of Contents

1.  [Features](#features)
2.  [Pipeline Overview](#pipeline-overview)
    *   [A. Document Ingestion Pipeline](#a-document-ingestion-pipeline)
    *   [B. User Query Processing Pipeline](#b-user-query-processing-pipeline)
3.  [Core Components](#core-components)
4.  [Setup](#setup)
5.  [Usage](#usage)

## Features

*   **Direct-to-S3 Document Ingestion**: Pre-upload SHA-256 deduplication (`ContentHash`) followed by direct browser-to-S3 presigned `PUT` uploads, server-side `HeadObject` size verification, and `Range: bytes=0-4199` magic-byte validation (`FileUploadService`).
*   **Intelligent Document Parsing**: Leverages LlamaParse for high-quality Markdown extraction from complex documents (e.g., PDFs).
*   **Semantic Chunking**: Dynamically segments documents based on semantic shifts rather than arbitrary token limits, ensuring contextual integrity.
*   **Hybrid Retrieval**: Combines semantic (vector similarity) and keyword (BM25) search for comprehensive and precise document chunk retrieval.
*   **Contextual Reranking**: Optimizes retrieved chunks using a reranker model to provide the most relevant context to the LLM.
*   **Personalized Responses**: Integrates user preferences for tailoring LLM outputs.
*   **Long-Term Memory Integration**: Utilizes a separate memory collection for conversational context and prior interactions.
*   **External Search Integration**: Ability to perform internet searches when a query requires real-time or broader information.
*   **Caching Mechanisms**: Employs Redis for global-level document caching (LlamaParse results) to reduce processing overhead.

## Pipeline Overview

### A. Document Ingestion Pipeline

This pipeline handles the secure and efficient upload, validation, parsing, and chunking of new documents.

```mermaid
flowchart TD
    Start((Start)) --> HashClient["Client Computes SHA-256 & Requests Presigned URL"]
    HashClient --> DedupCheck{"ContentHash Cache Hit?"}

    DedupCheck -- yes --> AttachCached["Attach Existing Document & Publish Complete (SSE)"]
    AttachCached --> Stop1((Stop))

    DedupCheck -- no --> DirectS3["Browser Uploads File Directly to AWS S3 (Presigned PUT)"]
    DirectS3 --> Confirm["Client Calls /confirm-upload"]
    Confirm --> Validate["Verify S3 Size (HeadObject) & Magic Bytes (Range 0-4199)"]
    Validate --> CheckValid{"Validation Fails?"}

    CheckValid -- yes --> DeleteReject["Delete S3 Object & Reject"]
    DeleteReject --> Stop2((Stop))

    CheckValid -- no --> Enqueue["Enqueue BullMQ Chunk Stage"]
    Enqueue --> WorkerDL["Worker Streams File from S3 to Local Temp"]
    WorkerDL --> CheckCache["Check LlamaParse Cache (Redis)"]
    CheckCache --> IsHit{"Cache Hit?"}

    IsHit -- yes --> Retrieve["Retrieve Markdown from Cache"]
    IsHit -- no --> CallAPI["Call LlamaParse API to Extract Markdown"]
    CallAPI --> CacheResult["Cache LlamaParse Result (Redis)"]

    Retrieve --> Chunking["Apply Semantic Chunking Logic"]
    CacheResult --> Chunking

    Chunking --> StoreChunks["Store Dense + BM25 Vectors in Qdrant & Cleanup Temp"]
    StoreChunks --> Ready["Document Ready for Retrieval (SSE 100%)"]
    Ready --> Stop3((Stop))
```
**Detailed Steps:**

1.  **Pre-Upload Hash & Presigned URL (`POST /chats/:id/upload-url`)**:
    *   The browser computes the file's SHA-256 hash using Web Crypto and requests a presigned upload URL.
    *   The API validates chat access, file extension, rate limits, and tier size limits, then checks `ContentHash`. On a cache hit, the existing document is attached immediately without uploading or chunking.
2.  **Direct Client-to-S3 Upload (`PUT`)**:
    *   On a cache miss, the client uploads the document directly to AWS S3 using a short-lived presigned `PUT` URL pinned to `Content-Type` and `Content-Length`, bypassing API server memory and disk buffering.
3.  **S3 Verification & Magic-Byte Check (`POST /chats/:id/confirm-upload`)**:
    *   The API verifies the object key belongs to the user, checks actual uploaded bytes with S3 `HeadObject`, and downloads only the first 4,200 bytes (`Range: bytes=0-4199`).
    *   `FileUploadService.validateDocumentFile` inspects binary magic bytes (plus extension/NUL-byte checks for plain-text and code files). Invalid or oversized objects are immediately deleted from S3.
4.  **Isolated Worker Download & LlamaParse Extraction**:
    *   BullMQ dispatches the `chunk` stage directly to a worker, which streams the file from S3 to its own local temp path and always deletes the temp file in `finally`.
    *   Before calling the LlamaParse API, `SemanticChunkingService` checks Redis using the document's `contentHash`. On a cache hit, cached Markdown is reused; on a cache miss, LlamaParse extracts structured Markdown and caches it in Redis (24h TTL).
5.  **Semantic Chunking**: The extracted Markdown undergoes `Semantic Chunking`:
    *   Breaking Markdown into structural segments (headings, paragraphs, lists, code, tables).
    *   Embedding segments and detecting topic boundaries via a sliding window and cosine similarity drops while enforcing min/max token limits.
6.  **Vector & Metadata Storage**: Dense embeddings and BM25 sparse vectors are upserted to Qdrant, `ContentHash` and `UploadedDocument` records are persisted in MongoDB, and a `100%` completion event is pushed over Redis Pub/Sub + SSE.

### B. User Query Processing Pipeline

This pipeline takes a user query, retrieves relevant information, and generates a personalized response using an LLM.

```mermaid
flowchart LR
    Start((Start)) --> Query["User Query"]
    Query --> CheckSearch["Check if Internet Search Needed?"]
    CheckSearch --> IsSearch{"Internet Search Needed?"}
    
    IsSearch -- yes --> PerformSearch["Perform Internet Search"]
    PerformSearch --> IntegrateSearch["Integrate Search Results"]
    IntegrateSearch --> Embed["Embed Query"]
    
    IsSearch -- no --> Embed
    
    Embed --> RetrieveMem["Retrieve Memory from Long-Term Memory Collection (RAG)"]
    RetrieveMem --> FetchPrefs["Fetch User Preferences from User Profile"]
    
    FetchPrefs --> SubStart
    
    subgraph ChunkingLogic ["Semantic Chunking Logic (Document Retrieval)"]
        SubStart["Retrieve Data from Document Collection"]
        Note[/"Hybrid Search:<br/>- Semantic Cosine Similarity<br/>- BM25 Keyword Search"/] -.-> SubStart
        SubStart --> SelectChunks["Select Top 20 Chunks"]
        SelectChunks --> PassReranker["Pass Top 20 Chunks into Reranker"]
        PassReranker --> OptimizeContext["Reranker Produces Optimized Context"]
    end
    
    OptimizeContext --> PassLLM["Pass Optimized Context to LLM"]
    PassLLM --> LLMGen["LLM Generates Response"]
    LLMGen --> Stop((Stop))
```

**Detailed Steps:**

1.  **User Query**: The user submits a natural language query.
2.  **Internet Search Check**: An initial assessment determines if the query requires up-to-date information or external context not available in the internal knowledge base. If so, an internet search is performed, and results are integrated.
3.  **Query Embedding**: The user query is transformed into a high-dimensional `vector embedding` using `embeddingService`.
4.  **Long-Term Memory Retrieval (RAG)**: The embedded query is used to retrieve relevant conversational history or prior context from a `long-term memory collection` (e.g., chat history, user-specific facts) using RAG principles.
5.  **User Preference Fetching**: User-specific preferences (from the `User Profile`) are fetched to tailor the LLM's response style, tone, or content to the user's needs.
6.  **Semantic Chunking Logic (Document Retrieval)**: This is the core RAG step for document interaction:
    *   **Hybrid Search**: The embedded query is used to retrieve relevant chunks from the `document collection` using a `hybrid search` approach:
        *   **Semantic Cosine Similarity**: Compares the query embedding against chunk embeddings to find semantically similar content.
        *   **BM25 Keyword Search**: Performs a traditional keyword-based search to ensure recall of important terms even if their semantic similarity is low.
    *   **Top 20 Chunks Selection**: A pool of the top 20 most relevant chunks (from both semantic and BM25 searches) is selected.
    *   **Reranking**: These 20 chunks are passed through a `reranker model` (e.g., using Voyage AI or a cross-encoder model). The reranker re-evaluates the relevance of these chunks in the context of the query, selecting the absolute most pertinent ones and providing an "optimized context."
7.  **LLM Generation**: The user query, retrieved long-term memory, user preferences, and the reranked, optimized document context are all fed into the `Large Language Model (LLM)`.
8.  **Response Generation**: The LLM generates a comprehensive, contextually aware, and personalized response to the user's query.


## Core Components
*   **`tsyringe`**: Dependency injection framework for managing service dependencies and promoting clean architecture.
*   **`Redis`**: Utilized for high-speed caching of LlamaParse results and potentially other temporary data.
*   **`BullMQ`**: (Implied, often used with Redis for background jobs) Likely used for asynchronous processing of document uploads and chunking.
*   **`LlamaCloud / LlamaParse`**: External API for advanced document parsing (especially PDFs) into structured Markdown.
*   **`Voyage AI`**: (Implied from user profile) Potentially used for advanced embedding models or reranking.
*   **`Qdrant`**: (Implied from user profile) Likely the vector database used for storing document embeddings and enabling efficient semantic search.
*   **`embeddingService`**: Custom service encapsulating calls to an embedding provider (e.g., Gemini, OpenAI) to generate vector representations of text.
*   **`computeFileHash`**: Utility for generating content hashes of files, crucial for cache key generation.

