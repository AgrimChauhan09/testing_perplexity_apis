export default function ConfigProSection() {
  return (
    <section className="ae-configpro-section">
      <div className="ae-section-inner ae-configpro-inner">
        <div className="ae-configpro-content">
          <p className="ae-configpro-eyebrow">Introducing ConfigPro</p>
          <h2 className="ae-configpro-title">Advanced Energy&apos;s Revolutionary Online Power Configurator</h2>
          <p className="ae-configpro-desc">
            With over 3 million configurable power supply combinations, this power solution algorithm
            optimizes cost and guides you to the ideal solution for MP, IMP, IVS, and MICROMP (UMP)
            configurable power supply families.
          </p>
          <a href="https://configpro.advancedenergy.com/" target="_blank" rel="noopener noreferrer" className="ae-btn-primary">
            Get Started
          </a>
        </div>
        <div className="ae-configpro-visual" aria-hidden="true">
          <div className="ae-configpro-icon">
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <rect x="2" y="3" width="20" height="14" rx="2" />
              <path d="M8 21h8M12 17v4" strokeLinecap="round" />
              <path d="M7 8h10M7 11h6" strokeLinecap="round" />
            </svg>
          </div>
        </div>
      </div>
    </section>
  );
}
