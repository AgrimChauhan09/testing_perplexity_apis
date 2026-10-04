import AeIcon from "./AeIcon";

const LINKS = [
  {
    label: "ConfigPro",
    href: "https://configpro.advancedenergy.com/",
    icon: "config",
    color: "#9a4c4c",
  },
  {
    label: "24x5 Sales & Tech Support Service",
    href: "#",
    icon: "chat",
    color: "#0f3b75",
  },
  {
    label: "Sample Request",
    href: "#",
    icon: "cpu",
    color: "#047857",
  },
  {
    label: "E-mail Signup",
    href: "#",
    icon: "email",
    color: "#c32969",
  },
];

export default function QuickLinks() {
  return (
    <aside className="ae-quicklinks" aria-label="Quick links">
      <ul className="ae-quicklinks-list">
        {LINKS.map((item) => (
          <li key={item.label}>
            <a href={item.href} className="ae-quicklink-item">
              <AeIcon name={item.icon} size={22} style={{ color: item.color }} />
              <strong>{item.label}</strong>
            </a>
          </li>
        ))}
      </ul>
    </aside>
  );
}
