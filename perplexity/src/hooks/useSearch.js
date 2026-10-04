import { useCallback, useState } from "react";
import { searchProducts } from "../services/directLine";
import { parseProductResults } from "../utils/parseProductResults";

export function useSearch() {
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [products, setProducts] = useState([]);
  const [summary, setSummary] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [hasSearched, setHasSearched] = useState(false);

  const submit = useCallback(async (rawQuery) => {
    const trimmed = rawQuery.trim();
    if (!trimmed || loading) return;

    setQuery(trimmed);
    setActiveQuery(trimmed);
    setLoading(true);
    setError(null);
    setHasSearched(true);
    setProducts([]);
    setSummary("");

    try {
      const responseText = await searchProducts(trimmed);
      const parsed = parseProductResults(responseText);
      setProducts(parsed.products);
      setSummary(parsed.summary);
    } catch (err) {
      console.error("[useSearch] search failed:", err);
      setError(err.message ?? "Search failed");
      setProducts([]);
      setSummary("");
    } finally {
      setLoading(false);
    }
  }, [loading]);

  const clear = useCallback(() => {
    setQuery("");
    setActiveQuery("");
    setProducts([]);
    setSummary("");
    setError(null);
    setHasSearched(false);
  }, []);

  return {
    query,
    activeQuery,
    products,
    summary,
    loading,
    error,
    hasSearched,
    submit,
    clear,
    setQuery,
  };
}