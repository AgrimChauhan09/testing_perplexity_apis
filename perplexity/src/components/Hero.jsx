import { useState, useEffect } from "react";
import { IMG } from "../constants/brand";

const SLIDES = [
  {
    id: 1,
    tag: "NEW! LPP300 Series",
    titleHtml: <>300 W Low Profile<br />Industrial and Medical Grade PSU</>,
    cta: "Visit LPP300 Series",
    img: IMG.heroLpp300,
  },
  {
    id: 2,
    tag: "NEW! AIF13WAC 600 W AC-DC Module",
    titleHtml: <>20% More Power in a Full-Brick Package</>,
    cta: "Visit AIF13WAC",
    img: IMG.heroAif,
  },
  {
    id: 3,
    tag: "NEW! LPP200 Series",
    titleHtml: <>200 W Single Output Low Profile PSU<br />for Medical and Industrial</>,
    cta: "Visit LPP200 Series",
    img: IMG.heroLpp200,
  },
  {
    id: 4,
    tag: "Field-proven. High Performance. Mission-critical power solutions.",
    titleHtml: null,
    cta: "Discover AE's Defense and Aero",
    img: IMG.heroDefense,
  },
];

export default function Hero() {
  const [current, setCurrent] = useState(0);
  const [imgError, setImgError] = useState({});

  useEffect(() => {
    const id = setInterval(() => {
      setCurrent((c) => (c + 1) % SLIDES.length);
    }, 5000);
    return () => clearInterval(id);
  }, []);

  const prev = () => setCurrent((c) => (c - 1 + SLIDES.length) % SLIDES.length);
  const next = () => setCurrent((c) => (c + 1) % SLIDES.length);
  const slide = SLIDES[current];

  return (
    <div className="ae-hero">
      <div className="ae-hero-bg">
        {!imgError[slide.id] ? (
          <img
            key={slide.id}
            src={slide.img}
            alt=""
            className="ae-hero-img"
            onError={() => setImgError((e) => ({ ...e, [slide.id]: true }))}
          />
        ) : (
          <div className="ae-hero-fallback" />
        )}
      </div>

      <div className="ae-hero-inner">
        <div className="ae-hero-content">
          <p className="ae-hero-tag">{slide.tag}</p>
          {slide.titleHtml && (
            <h2 className="ae-hero-title">{slide.titleHtml}</h2>
          )}
          <a href="#" className="ae-hero-btn">
            {slide.cta}
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
              <path d="M5 12h14M12 5l7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </a>
        </div>

      </div>

      <div className="ae-hero-carousel-buttons">
        <div className="ae-hero-carousel-buttons-inner">
          <button className="ae-hero-carousel-btn" onClick={prev} aria-label="Previous slide" type="button">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true">
              <path d="M32 0C14.285 0 0 14.285 0 32s14.285 32 32 32 32-14.285 32-32S49.715 0 32 0zm0 1.523A30.393 30.393 0 0 1 62.477 32 30.393 30.393 0 0 1 32 62.477 30.393 30.393 0 0 1 1.523 32 30.393 30.393 0 0 1 32 1.523zm3.047 21.586a1.272 1.272 0 0 0-.9.371l-7.62 7.62a1.273 1.273 0 0 0 0 1.8l7.62 7.62a1.272 1.272 0 0 0 1.8 0 1.272 1.272 0 0 0 0-1.801L29.23 32l6.718-6.719a1.272 1.272 0 0 0 0-1.8 1.272 1.272 0 0 0-.9-.372z" />
            </svg>
          </button>
          <button className="ae-hero-carousel-btn ae-hero-carousel-btn-next" onClick={next} aria-label="Next slide" type="button">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" aria-hidden="true">
              <path d="M32 0c17.715 0 32 14.285 32 32S49.715 64 32 64 0 49.715 0 32 14.285 0 32 0Zm0 1.523A30.393 30.393 0 0 0 1.523 32 30.393 30.393 0 0 0 32 62.477 30.393 30.393 0 0 0 62.477 32 30.393 30.393 0 0 0 32 1.523ZM28.953 23.11a1.272 1.272 0 0 1 .9.371l7.62 7.62a1.273 1.273 0 0 1 0 1.8l-7.62 7.62a1.272 1.272 0 0 1-1.8 0 1.272 1.272 0 0 1 0-1.801L34.77 32l-6.718-6.719a1.272 1.272 0 0 1 0-1.8 1.272 1.272 0 0 1 .9-.372z" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
