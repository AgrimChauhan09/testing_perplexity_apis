import { LOGO_FOOTER } from "../constants/brand";

const QUICK_LINKS = [
  "About AE",
  "Careers",
  "Contact Us",
  "Investor Relations",
  "News & Events",
  "Sales & Distribution",
];

const SOCIAL = [
  { label: "Facebook", href: "http://www.facebook.com/pages/Advanced-Energy-Industries-Inc/96717126125" },
  { label: "LinkedIn", href: "https://www.linkedin.com/company/advancedenergy" },
  { label: "Twitter", href: "http://x.com/advenergy" },
  { label: "YouTube", href: "https://www.youtube.com/@advancedenergy8096" },
];

const LEGAL = [
  "Privacy Policy",
  "Legal",
  "Quality",
  "Sitemap",
  "Supplier Portal",
  "Privacy Preferences",
];

export default function Footer() {
  return (
    <footer className="ae-footer">
      <div className="ae-footer-main">
        <div className="ae-section-inner ae-footer-top">
          <div className="ae-footer-brand-block">
            <img src={LOGO_FOOTER} alt="Advanced Energy logo" className="ae-footer-logo-img" loading="lazy" />
            <div className="ae-footer-about">
              <h4>Advanced Energy shapes and transforms how power is used, delivered and managed</h4>
              <p>
                Our long history of innovation and technology leadership, broad portfolio of proprietary
                products and global technical talent help solve our customers&apos; most challenging power
                delivery problems for:
              </p>
              <ul>
                <li>Semiconductor Equipment</li>
                <li>Industrial and Medical Product</li>
                <li>Data Center Computing</li>
                <li>Telecom and Networking Applications</li>
              </ul>
            </div>
          </div>

          <div className="ae-footer-links-block">
            <div className="ae-footer-col">
              <h4 className="ae-footer-col-heading">Quick Links</h4>
              <ul className="ae-footer-col-links">
                {QUICK_LINKS.map((link) => (
                  <li key={link}><a href="#">{link}</a></li>
                ))}
              </ul>
            </div>
            <div className="ae-footer-col">
              <h4 className="ae-footer-col-heading">Connect with Advanced Energy</h4>
              <div className="ae-footer-social">
                {SOCIAL.map((s) => (
                  <a key={s.label} href={s.href} target="_blank" rel="noopener noreferrer" aria-label={s.label}>
                    {s.label}
                  </a>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="ae-footer-legal">
        <div className="ae-section-inner ae-footer-legal-inner">
          <div className="ae-footer-legal-links">
            {LEGAL.map((link) => (
              <a key={link} href="#">{link}</a>
            ))}
          </div>
          <div className="ae-footer-privacy-links">
            <a href="#">Do Not Sell or Share My Personal Information</a>
            <a href="#">Limit the Use of My Sensitive Personal Information</a>
          </div>
          <p className="ae-footer-copyright">
            <strong>© Copyright {new Date().getFullYear()}</strong>
            {" "}Advanced Energy{" "}
            <span className="ae-footer-build">| Build: 38696</span>
          </p>
        </div>
      </div>
    </footer>
  );
}
