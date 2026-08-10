import { useEffect } from "react";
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
import { usePerplexitySearch } from "./hooks/usePerplexitySearch";

export default function App() {
  const searchState = usePerplexitySearch();
  const {
    activeSession,
    activeSessionId,
    loading,
    submitQuery,
    clearActiveSession,
    createSession,
  } = searchState;

  // True once there's an active project at all — whether it already has
  // questions in it, or is a brand-new empty project just created via
  // "New Project" and waiting for its first question.
  const hasSearched = Boolean(activeSessionId);

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [hasSearched]);

  const handleSearch = (queryText) => {
    submitQuery(queryText, { isHeaderSearch: true });
  };

  const handleClear = () => {
    clearActiveSession();
  };

  // Clicking the search icon/box with nothing typed yet should still open
  // the (empty) search panel, ready to type — same as "New Project".
  const handleOpenSearch = () => {
    if (!hasSearched) createSession();
  };

  return (
    <div className={`ae-root ${hasSearched ? "ae-search-active" : ""}`}>
      <div className="ae-model2-root">
        <Navbar
          onSearch={handleSearch}
          onClear={handleClear}
          onOpenSearch={handleOpenSearch}
          loading={loading}
          hasSearched={hasSearched}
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


