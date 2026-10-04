import { IMG } from "../constants/brand";

const APPLICATIONS = [
  {
    id: 1,
    name: "Life Science",
    desc: "Advanced Energy's power supplies offer a reliable, accurate, ultra-low ripple high voltage power delivery that elevates the performance of life science instruments.",
    img: IMG.appLifeScience,
  },
  {
    id: 2,
    name: "Infusion Pumps",
    desc: "These power supply solutions are carefully designed to meet the specific power requirements of infusion pumps, while also prioritizing factors such as reliability, safety, size and weight, efficiency, and compatibility.",
    img: IMG.appInfusion,
  },
  {
    id: 3,
    name: "Data Center Computing",
    desc: "As a leading power solutions provider, we offer a comprehensive portfolio of products that simplify architectures, enabling swift deployment in data centers.",
    img: IMG.appDataCenter,
  },
  {
    id: 4,
    name: "Defense and Aerospace",
    desc: "Defense and Aerospace applications demand reliable operation in harsh environments. Our AC-DC power supplies and DC-DC converters are critical components for powering sensitive electronics and ensuring safe and dependable operation in rugged conditions.",
    img: IMG.appDefense,
  },
];

export default function ApplicationsSection() {
  return (
    <section className="ae-apps-section">
      <div className="ae-section-inner">
        <header className="ae-section-header ae-section-header-row">
          <h2 className="ae-section-title">New &amp; Featured Applications</h2>
          <a href="#" className="ae-section-view-all">Explore All Applications</a>
        </header>
        <div className="ae-apps-grid">
          {APPLICATIONS.map((app) => (
            <div key={app.id} className="ae-app-list-card">
              <article className="ae-page-card">
                <a href="#" className="ae-page-card-img-link">
                  <img src={app.img} alt="" className="ae-page-card-img" loading="lazy" />
                </a>
                <div className="ae-page-card-body">
                  <a href="#" className="ae-page-card-text-link">
                    <h3 className="ae-app-name">{app.name}</h3>
                    <p className="ae-app-desc">{app.desc}</p>
                  </a>
                  <a href="#" className="ae-app-explore">
                    Explore {app.name}
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                      <path d="M5 12h14M12 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </a>
                </div>
              </article>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
