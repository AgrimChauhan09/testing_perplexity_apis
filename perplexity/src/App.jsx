import { useState, useEffect } from "react";
import Navbar from "./components/Navbar";
import Hero from "./components/Hero";
import QuickLinks from "./components/QuickLinks";
import FeaturedProducts from "./components/FeaturedProducts";
import ApplicationsSection from "./components/ApplicationsSection";
import FeaturedVideos from "./components/FeaturedVideos";
import ConfigProSection from "./components/ConfigProSection";
import LatestNews from "./components/LatestNews";
import Footer from "./components/Footer";
import ChatWidget from "./components/ChatWidget";
import PerplexitySearchLayout from "./components/perplexity/PerplexitySearchLayout";
import AdminLogin from "./components/admin/AdminLogin";
import AdminPortal from "./components/admin/AdminPortal";
import { usePerplexitySearch } from "./hooks/usePerplexitySearch";

export default function App() {
  const searchState = usePerplexitySearch();
  const {
    activeSession,
    activeSessionId,
    activeProjectId,
    loading,
    submitQuery,
    clearActiveSession,
    createSession,
    toolMode,
    setToolMode,
  } = searchState;

  const [isAdminView, setIsAdminView] = useState(() => {
    return window.location.pathname === "/admin" || window.location.hash === "#/admin";
  });

  const [adminToken, setAdminToken] = useState(() => {
    return localStorage.getItem("ae_admin_token") || "";
  });

  useEffect(() => {
    const handlePopState = () => {
      setIsAdminView(window.location.pathname === "/admin" || window.location.hash === "#/admin");
    };
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const openAdminView = () => {
    setIsAdminView(true);
    window.history.pushState(null, "", "/admin");
  };

  const closeAdminView = () => {
    setIsAdminView(false);
    window.history.pushState(null, "", "/");
  };

  const handleAdminLoginSuccess = (token) => {
    setAdminToken(token);
  };

  const handleAdminLogout = () => {
    localStorage.removeItem("ae_admin_token");
    setAdminToken("");
  };

  const [isSearchOpen, setIsSearchOpen] = useState(false);

  // True once search panel should be displayed (session, project, or explicitly opened)
  const hasSearched = isSearchOpen || Boolean(activeSessionId) || Boolean(activeProjectId);

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [hasSearched, isAdminView]);

  const handleSearch = (queryText) => {
    if (isAdminView) closeAdminView();
    setIsSearchOpen(true);
    submitQuery(queryText, { isHeaderSearch: true });
  };

  const handleClear = () => {
    setIsSearchOpen(false);
    clearActiveSession();
  };

  const handleOpenSearch = () => {
    if (isAdminView) closeAdminView();
    setIsSearchOpen(true);
  };

  if (isAdminView) {
    return (
      <div className="ae-root ae-admin-root">
        {adminToken ? (
          <AdminPortal
            adminToken={adminToken}
            onLogout={handleAdminLogout}
            onBackToSearch={closeAdminView}
          />
        ) : (
          <AdminLogin
            onLoginSuccess={handleAdminLoginSuccess}
            onBackToSearch={closeAdminView}
          />
        )}
      </div>
    );
  }

  return (
    <div className={`ae-root ${hasSearched ? "ae-search-active" : ""}`}>
      <div className="ae-model2-root">
        <Navbar
          onSearch={handleSearch}
          onClear={handleClear}
          onOpenSearch={handleOpenSearch}
          onOpenAdmin={openAdminView}
          loading={loading}
          hasSearched={hasSearched}
          toolMode={toolMode}
          onToolModeChange={setToolMode}
        />
        <main className="ae-model2-main">
          {hasSearched ? (
            <PerplexitySearchLayout searchState={searchState} />
          ) : (
            <>
              <div className="ae-hero-section">
                <div className="ae-hero-wrapper">
                  <div className="ae-hero-clipper">
                    <Hero />
                  </div>
                  <QuickLinks />
                </div>
              </div>
              <FeaturedProducts />
              <ApplicationsSection />
              <FeaturedVideos />
              <ConfigProSection />
              <LatestNews />
            </>
          )}
        </main>
        {!hasSearched && <Footer />}
        <ChatWidget />
      </div>
    </div>
  );
}


