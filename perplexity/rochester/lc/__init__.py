"""LangChain / LangGraph layer for the Rochester RAG.

Standard pieces come from LangChain (Embeddings, BaseRetriever, ChatOpenAI, prompts, LangGraph flow).
Rochester's domain rules (MPN identity checks, grounding guards, answer cleanup) stay as the plain
Python modules they were ported to and are called from here.
"""
