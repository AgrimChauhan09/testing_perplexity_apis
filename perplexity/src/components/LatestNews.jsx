import { IMG } from "../constants/brand";

const ARTICLES = [
  {
    id: 1,
    type: "Blog",
    date: "June 08, 2026",
    title: "Advanced Energy at SVC TechCon 2026: Practical Thin-Film Processing Insights",
    excerpt: "Advanced Energy attended SVC TechnCon 2026 and reinforced its leadership through expertise in precision power, in-situ measurement, and data-driven process understanding.",
    img: IMG.newsSvc,
    author: "Craig Rappe",
  },
  {
    id: 2,
    type: "News",
    date: "June 03, 2026",
    title: "Advanced Energy Introduces 800 V DC Converters for Next-Generation AI Data Centers",
    excerpt: "New DC-DC Converters Deliver Best-In-Class Peak Power Efficiency and Density for next generation 800 V DC AI data center power architecture.",
    img: null,
  },
  {
    id: 3,
    type: "News",
    date: "May 18, 2026",
    title: "Advanced Energy Announces Closing of $1.15 Billion 0% Convertible Senior Notes",
    excerpt: "Advanced Energy Industries, Inc. announced the closing of its previously announced private offering of $1.15 billion aggregate principal amount of 0% Convertible Senior Notes due 2031.",
    img: null,
  },
];

export default function LatestNews() {
  return (
    <section className="ae-news-section">
      <div className="ae-section-inner">
        <header className="ae-section-header ae-section-header-row">
          <h2 className="ae-section-title">Latest from Advanced Energy</h2>
          <a href="#" className="ae-section-view-all">All News &amp; Events</a>
        </header>
        <div className="ae-news-grid">
          {ARTICLES.map((article) => (
            <article key={article.id} className="ae-news-card">
              <a href="#" className="ae-news-card-link">
                {article.img ? (
                  <div className="ae-news-img-wrap">
                    <img src={article.img} alt="" className="ae-news-img" loading="lazy" />
                  </div>
                ) : (
                  <div className="ae-news-img-wrap ae-news-img-placeholder" />
                )}
                <div className="ae-news-body">
                  <div className="ae-news-meta">
                    <span className="ae-news-type">{article.type}</span>
                    <span className="ae-news-date">{article.date}</span>
                  </div>
                  <h3 className="ae-news-title">{article.title}</h3>
                  <p className="ae-news-excerpt">{article.excerpt}</p>
                  {article.author && (
                    <p className="ae-news-author">By {article.author}</p>
                  )}
                </div>
              </a>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
