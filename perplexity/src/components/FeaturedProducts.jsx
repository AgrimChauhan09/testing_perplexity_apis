import { IMG } from "../constants/brand";
import AeIcon from "./AeIcon";

const PRODUCTS = [
  {
    id: 1,
    name: "LPP300 Series",
    badge: "New",
    desc: "300 W Single Output Low Profile Medical and Industrial Grade PSU",
    img: IMG.productLpp300,
  },
  {
    id: 2,
    name: "SLB1000 Series",
    badge: "Featured",
    desc: "1000 W Enclosed PSU for Industrial and Medical",
    img: IMG.productSlb1000,
    featured: true,
  },
  {
    id: 3,
    name: "AIF13WAC",
    badge: "New",
    desc: "600 W AC-DC Board Mounted Power Module",
    img: IMG.productAif,
  },
  {
    id: 4,
    name: "LPP200 Series",
    badge: "New",
    desc: "200 W Single Output Low Profile Medical and Industrial Grade PSU",
    img: IMG.productLpp200,
  },
];

function ProductCard({ product }) {
  return (
    <article className={`ae-product-card${product.featured ? " ae-product-card-featured" : ""}`}>
      <a href="#" className="ae-product-card-link">
        <img src={product.img} alt="" className="ae-product-img" loading="lazy" aria-hidden="true" />
        <div className="ae-product-info">
          <h3 className="ae-product-name">
            <span className="ae-product-badge">{product.badge}</span>
            {" "}{product.name}
          </h3>
          <p className="ae-product-desc">{product.desc}</p>
        </div>
      </a>
      <div className="ae-product-actions">
        <a href="#" className="ae-product-ds">
          <AeIcon name="datasheet" size={14} />
          Datasheet
        </a>
      </div>
    </article>
  );
}

export default function FeaturedProducts() {
  return (
    <section className="ae-products-section">
      <div className="ae-products-inner">
        <header className="ae-products-heading">
          <h2 className="ae-section-hero-title">Precision. Power. Performance. Trust.</h2>
          <h3 className="ae-section-subtitle">
            Cutting-Edge Products from the Innovation Powerhouse
          </h3>
        </header>
        <div className="ae-products-grid">
          {PRODUCTS.map((p) => (
            <ProductCard key={p.id} product={p} />
          ))}
        </div>
        <div className="ae-section-cta">
          <a href="#" className="ae-btn-main ae-btn-main-lg">
            Explore All Products
            <AeIcon name="button-arrow" size={14} />
          </a>
        </div>
      </div>
    </section>
  );
}
