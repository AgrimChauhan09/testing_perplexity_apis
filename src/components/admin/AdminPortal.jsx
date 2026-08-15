import React, { useState, useEffect, useCallback } from "react";
import AeIcon from "../AeIcon";

export default function AdminPortal({ adminToken, onLogout, onBackToSearch }) {
  const [stats, setStats] = useState(null);
  const [queries, setQueries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Table filtering & search
  const [searchFilter, setSearchFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("all"); // "all" | "cache" | "api" | "repeated"
  const [selectedQueryDetail, setSelectedQueryDetail] = useState(null);
  const [inspectLoading, setInspectLoading] = useState(false);

  const handleInspectQuery = async (item) => {
    setSelectedQueryDetail(item);
    setInspectLoading(true);
    try {
      const res = await fetch(`/api/admin/query-detail?query=${encodeURIComponent(item.query)}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (res.ok) {
        const data = await res.json();
        if (data.detail) {
          setSelectedQueryDetail((prev) =>
            prev && prev.id === item.id
              ? { ...prev, answer: data.detail.answer, sources: data.detail.sources }
              : prev
          );
        }
      }
    } catch (e) {
      console.error("[AdminPortal] Error fetching query detail:", e);
    } finally {
      setInspectLoading(false);
    }
  };

  // Crawler trigger state
  const [triggeringCrawler, setTriggeringCrawler] = useState(false);
  const [crawlerToast, setCrawlerToast] = useState(null);

  const fetchAdminData = useCallback(async () => {
    if (!adminToken) return;
    setLoading(true);
    setError(null);

    try {
      const headers = { Authorization: `Bearer ${adminToken}` };
      const [statsRes, queriesRes] = await Promise.all([
        fetch("/api/admin/stats", { headers }),
        fetch("/api/admin/queries", { headers }),
      ]);

      if (statsRes.status === 401 || queriesRes.status === 401) {
        onLogout();
        return;
      }

      if (!statsRes.ok || !queriesRes.ok) {
        throw new Error("Failed to load admin analytics data");
      }

      const statsData = await statsRes.json();
      const queriesData = await queriesRes.json();

      setStats(statsData.stats || null);
      setQueries(queriesData.queries || []);
    } catch (err) {
      console.error("[AdminPortal] Fetch error:", err);
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [adminToken, onLogout]);

  useEffect(() => {
    fetchAdminData();
    const interval = setInterval(fetchAdminData, 15000); // refresh every 15s
    return () => clearInterval(interval);
  }, [fetchAdminData]);

  const handleRunCrawler = async () => {
    if (triggeringCrawler || !adminToken) return;
    setTriggeringCrawler(true);
    setCrawlerToast(null);

    try {
      const res = await fetch("/api/admin/crawler/run", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminToken}`,
          "Content-Type": "application/json",
        },
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Crawler execution failed");

      setCrawlerToast(`Crawler finished successfully! Refreshed ${data.result?.updatedCount || 0} repeated queries.`);
      await fetchAdminData();
    } catch (err) {
      setCrawlerToast(`Crawler error: ${err.message}`);
    } finally {
      setTriggeringCrawler(false);
      setTimeout(() => setCrawlerToast(null), 5000);
    }
  };

  // Filter query rows
  const filteredQueries = queries.filter((item) => {
    const textMatch =
      !searchFilter ||
      (item.query || "").toLowerCase().includes(searchFilter.toLowerCase()) ||
      (item.userId || "").toLowerCase().includes(searchFilter.toLowerCase());

    if (!textMatch) return false;

    if (statusFilter === "cache") return item.fromCache;
    if (statusFilter === "api") return !item.fromCache;
    if (statusFilter === "repeated") return item.isRepeated || item.repeatCount > 1;
    return true;
  });

  return (
    <div className="ae-admin-portal">
      {/* Top Navbar */}
      <header className="ae-admin-topbar">
        <div className="ae-admin-topbar-left">
          <div className="ae-admin-brand-icon">
            <AeIcon name="sparkles" size={22} />
          </div>
          <div>
            <h1 className="ae-admin-portal-title">Advanced Energy Admin Portal</h1>
            <p className="ae-admin-portal-subtitle">Query Telemetry, Cache Proofs & Background Crawler</p>
          </div>
        </div>

        <div className="ae-admin-topbar-right">
          <button
            type="button"
            onClick={handleRunCrawler}
            disabled={triggeringCrawler}
            className="ae-admin-btn-crawler"
            title="Trigger immediate crawler pass to update repeated queries"
          >
            <AeIcon name="refresh" size={15} className={triggeringCrawler ? "ae-spin" : ""} />
            <span>{triggeringCrawler ? "Running Crawler..." : "Run Crawler Now"}</span>
          </button>

          <button type="button" onClick={onBackToSearch} className="ae-admin-btn-nav">
            ← Back to AI Search
          </button>

          <button type="button" onClick={onLogout} className="ae-admin-btn-logout" title="Log out of Admin Portal">
            Logout
          </button>
        </div>
      </header>

      {crawlerToast && (
        <div className="ae-admin-toast-banner">
          <AeIcon name="check" size={16} />
          <span>{crawlerToast}</span>
        </div>
      )}

      {error && (
        <div className="ae-admin-error-box">
          <AeIcon name="alert-circle" size={18} />
          <span>{error}</span>
        </div>
      )}

      {/* Main Dashboard Content */}
      <main className="ae-admin-main-container">
        {/* KPI Stats Overview Cards */}
        {stats && (
          <div className="ae-admin-stats-grid">
            <div className="ae-admin-stat-card">
              <div className="ae-stat-header">
                <span className="ae-stat-label">Total Queries</span>
                <AeIcon name="search" size={18} className="ae-stat-icon" />
              </div>
              <div className="ae-stat-value">{stats.totalQueries}</div>
              <div className="ae-stat-subtext">Across all user sessions</div>
            </div>

            <div className="ae-admin-stat-card">
              <div className="ae-stat-header">
                <span className="ae-stat-label">Cache Hit Rate</span>
                <AeIcon name="cpu" size={18} className="ae-stat-icon" />
              </div>
              <div className="ae-stat-value ae-text-green">{stats.cacheHitRate}%</div>
              <div className="ae-stat-subtext">
                {stats.cacheHitCount} Hits • {stats.apiCallCount} API Calls
              </div>
            </div>

            <div className="ae-admin-stat-card">
              <div className="ae-stat-header">
                <span className="ae-stat-label">Latency Speedup</span>
                <AeIcon name="sparkles" size={18} className="ae-stat-icon" />
              </div>
              <div className="ae-stat-value ae-text-orange">{stats.speedupFactor}x Faster</div>
              <div className="ae-stat-subtext">
                Cache: <strong>{(stats.avgCacheTimeMs / 1000).toFixed(2)}s</strong> vs API: <strong>{(stats.avgApiTimeMs / 1000).toFixed(2)} s</strong>
              </div>
            </div>

            <div className="ae-admin-stat-card">
              <div className="ae-stat-header">
                <span className="ae-stat-label">Crawler Status</span>
                <AeIcon name="config" size={18} className="ae-stat-icon" />
              </div>
              <div className="ae-stat-value ae-text-blue">
                {stats.crawlerStatus?.status === "running" ? "🔄 Running" : "🟢 Active"}
              </div>
              <div className="ae-stat-subtext">
                {stats.repeatedQueryCount} repeated queries monitored
              </div>
            </div>
          </div>
        )}

        {/* Query Analytics Section */}
        <section className="ae-admin-table-section">
          <div className="ae-admin-table-header">
            <div className="ae-table-title-wrap">
              <h2>User Queries Analytics & Cache Proofs</h2>
              <span className="ae-table-count-badge">{filteredQueries.length} Entries</span>
            </div>

            <div className="ae-table-controls">
              {/* Search input */}
              <div className="ae-admin-search-input-wrap">
                <AeIcon name="search" size={14} />
                <input
                  type="text"
                  placeholder="Filter by query or user..."
                  value={searchFilter}
                  onChange={(e) => setSearchFilter(e.target.value)}
                />
                {searchFilter && (
                  <button type="button" onClick={() => setSearchFilter("")} className="ae-clear-filter">
                    ✕
                  </button>
                )}
              </div>

              {/* Status Filter Tabs */}
              <div className="ae-admin-filter-tabs">
                <button
                  type="button"
                  className={statusFilter === "all" ? "active" : ""}
                  onClick={() => setStatusFilter("all")}
                >
                  All
                </button>
                <button
                  type="button"
                  className={statusFilter === "cache" ? "active" : ""}
                  onClick={() => setStatusFilter("cache")}
                >
                  Cache Hits
                </button>
                <button
                  type="button"
                  className={statusFilter === "api" ? "active" : ""}
                  onClick={() => setStatusFilter("api")}
                >
                  API Calls
                </button>
                <button
                  type="button"
                  className={statusFilter === "repeated" ? "active" : ""}
                  onClick={() => setStatusFilter("repeated")}
                >
                  Repeated Queries
                </button>
              </div>
            </div>
          </div>

          {/* Data Table */}
          <div className="ae-admin-table-container">
            {loading ? (
              <div className="ae-admin-loading">Loading telemetry records...</div>
            ) : filteredQueries.length === 0 ? (
              <div className="ae-admin-empty">No queries match the selected filters.</div>
            ) : (
              <table className="ae-admin-table">
                <thead>
                  <tr>
                    {/* <th>Session</th> */}
                    <th>Query Text</th>
                    <th>Cache Status & Proof</th>
                    <th>Similarity Score</th>
                    <th>Response Time</th>
                    <th>Timestamp</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredQueries.map((item) => (
                    <tr
                      key={item.id}
                      className={item.isRepeated ? "ae-row-repeated" : ""}
                    >
                      {/* User / Session */}
                      {/* <td className="ae-col-user">
                        <span className="ae-user-pill">
                          <AeIcon name="user" size={12} />
                          {item.userId}
                        </span>
                      </td> */}

                      {/* Query Text & Repeated Highlight */}
                      <td className="ae-col-query">
                        <div className="ae-query-text-wrap">
                          <span className="ae-query-text">{item.query}</span>
                          {item.isRepeated && (
                            <span className="ae-repeated-badge" title="Query has been asked multiple times">
                              🔁 Repeated {item.repeatCount}x
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Cache Status Badge */}
                      <td className="ae-col-status">
                        {item.fromCache ? (
                          <span className="ae-badge-status ae-badge-cache-hit">
                            🟢 Cache Hit
                          </span>
                        ) : (
                          <span className="ae-badge-status ae-badge-api-call">
                            🔵 API Called
                          </span>
                        )}
                      </td>

                      {/* Similarity Score */}
                      <td className="ae-col-similarity">
                        {item.fromCache ? (
                          <span className="ae-similarity-text">
                            {(item.similarityScore * 100).toFixed(1)}% match
                          </span>
                        ) : (
                          <span className="ae-similarity-na">—</span>
                        )}
                      </td>

                      {/* Response Time Column */}
                      <td className="ae-col-time">
                        <span
                          className={`ae-time-badge ${item.fromCache ? "ae-time-fast" : "ae-time-slow"
                            }`}
                        >
                          {item.fromCache
                            ? `⚡ ${(item.responseTimeMs / 1000).toFixed(2)} s`
                            : `⏱️ ${(item.responseTimeMs / 1000).toFixed(2)} s`}
                        </span>
                      </td>

                      {/* Timestamp */}
                      <td className="ae-col-timestamp">
                        {new Date(item.timestamp).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                        {", "}
                        {new Date(item.timestamp).toDateString([], {
                          year: "numeric",
                          month: "numeric",
                          day: "numeric",
                        })
                        }
                      </td>

                      {/* Actions */}
                      <td className="ae-col-actions">
                        <button
                          type="button"
                          onClick={() => handleInspectQuery(item)}
                          className="ae-btn-view-detail"
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>

        {/* Query Detail Inspection Modal */}
        {selectedQueryDetail && (
          <div className="ae-modal-overlay" onClick={() => setSelectedQueryDetail(null)}>
            <div className="ae-admin-detail-modal" onClick={(e) => e.stopPropagation()}>
              <header className="ae-modal-header">
                <h3>Query Inspection & Metric Detail</h3>
                <button type="button" onClick={() => setSelectedQueryDetail(null)} className="ae-close-modal">
                  ✕
                </button>
              </header>

              <div className="ae-modal-body">
                <div className="ae-detail-group">
                  <label>User Query</label>
                  <div className="ae-detail-box">{selectedQueryDetail.query}</div>
                </div>

                <div className="ae-detail-grid">
                  <div>
                    <label>Source Pipeline</label>
                    <div className="ae-detail-val">
                      {selectedQueryDetail.fromCache ? "ChromaDB Cloud Semantic Cache" : "Live Perplexity API"}
                    </div>
                  </div>

                  <div>
                    <label>Similarity Score</label>
                    <div className="ae-detail-val">
                      {selectedQueryDetail.fromCache
                        ? `${(selectedQueryDetail.similarityScore * 100).toFixed(2)}%`
                        : "N/A (Fresh Generation)"}
                    </div>
                  </div>

                  <div>
                    <label>Total Response Time</label>
                    <div className="ae-detail-val">
                      {(selectedQueryDetail.responseTimeMs / 1000).toFixed(2)}s
                    </div>
                  </div>

                  <div>
                    <label>Query Repeat Count</label>
                    <div className="ae-detail-val">
                      {selectedQueryDetail.repeatCount || 1} times
                    </div>
                  </div>
                </div>

                {inspectLoading && !selectedQueryDetail.answer && (
                  <div className="ae-detail-group">
                    <label>Cached / Generated Answer Preview</label>
                    <div className="ae-detail-box ae-detail-answer-box" style={{ color: "#94a3b8", fontStyle: "italic" }}>
                      Fetching full context & answer from ChromaDB...
                    </div>
                  </div>
                )}

                {selectedQueryDetail.answer && (
                  <div className="ae-detail-group">
                    <label>Cached / Generated Answer Preview</label>
                    <div className="ae-detail-box ae-detail-answer-box">
                      {selectedQueryDetail.answer}
                    </div>
                  </div>
                )}

                {selectedQueryDetail.sources && selectedQueryDetail.sources.length > 0 && (
                  <div className="ae-detail-group">
                    <label>Retrieved Sources ({selectedQueryDetail.sources.length})</label>
                    <ul className="ae-detail-sources-list">
                      {selectedQueryDetail.sources.map((s, idx) => (
                        <li key={idx}>
                          <a href={s.url} target="_blank" rel="noopener noreferrer">
                            [{idx + 1}] {s.title || s.url}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              <footer className="ae-modal-footer">
                <button type="button" onClick={() => setSelectedQueryDetail(null)} className="ae-btn-close-modal">
                  Close
                </button>
              </footer>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}