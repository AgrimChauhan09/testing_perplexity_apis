import { ytThumb } from "../constants/brand";

const VIDEOS = [
  {
    id: "jCcd_fRlYic",
    title: "LPP300 Series - 300 W Single Output Low Profile Medical and Industrial Grade PSU",
    desc: "Advanced Energy's LPP300 AC-DC power supplies of low-profile (0.75\") open-frame design are particularly well-suited for medical and industrial applications where space constraints are critical.",
  },
  {
    id: "cOhC0n5aUmU",
    title: "AIF13WAC 600 W Full-Brick AC-DC BMP Converter",
    desc: "Advanced Energy's Artesyn AIF13WAC 600 W board mount power converter is designed for contact-cooled telecom and industrial applications.",
  },
  {
    id: "QtB9tIYJQx4",
    title: "Modified Standard Solutions Tailored to Your Requirements",
    desc: "Advanced Energy provides customized power solutions for a wide range of markets, backed by decades of expertise and world-class manufacturing.",
  },
];

export default function FeaturedVideos() {
  return (
    <section className="ae-videos-section">
      <div className="ae-section-inner">
        <header className="ae-section-header ae-section-header-row">
          <h2 className="ae-section-title">Featured Videos</h2>
          <a href="#" className="ae-btn-primary ae-btn-sm">View All</a>
        </header>
        <div className="ae-videos-grid">
          {VIDEOS.map((video) => (
            <article key={video.id} className="ae-video-card">
              <a href={`https://www.youtube.com/watch?v=${video.id}`} target="_blank" rel="noopener noreferrer" className="ae-video-thumb-wrap">
                <img src={ytThumb(video.id)} alt="" className="ae-video-thumb" loading="lazy" />
                <span className="ae-video-play" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </span>
              </a>
              <div className="ae-video-body">
                <h3 className="ae-video-title">{video.title}</h3>
                <p className="ae-video-desc">{video.desc}</p>
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
