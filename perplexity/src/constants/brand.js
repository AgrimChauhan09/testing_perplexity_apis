export const AE = "https://www.advancedenergy.com";

export const HUMAN_CONTACT_URL = `${AE}/en-us/contact-us/`;

/** Opens in a new tab from the widget to the configured human-support channel. */
export const SALESFORCE_AGENT_URL =
  import.meta.env.VITE_SALESFORCE_AGENT_URL || HUMAN_CONTACT_URL;

// Salesforce Embedded Messaging logo (from live AE site branding config)
export const LOGO_CHAT =
  "https://advenergy.my.salesforce.com/servlet/servlet.ImageServer?id=015RP000002Hk25&oid=00D300000006eQ5";

export const LOGO_CHAT_LOCAL = "/ae-chat-logo.png";

export const CHAT_AVATAR = `${AE}/images/ae_placeholder.png`;

export const CHAT_BRAND = {
  headerBackground: "#FE5000",
  chatButton: "#FE5000",
  width: 320,
  height: 480,
};

export const LOGO_HEADER =
  `${AE}/getattachment/92b04213-eac5-462f-8670-5027cbea328f/AE_Logo_Orange_White_Horizontal.svg`;

export const LOGO_FOOTER =
  `${AE}/getattachment/653e3734-ddbb-4dad-803b-5deb24be8456/AE-Footer-Logo.svg`;

export const IMG = {
  heroLpp300: `${AE}/getattachment/24d9e5aa-9478-4d90-a827-c1037230c3df/LPP300-Banner.jpg?lang=en-us`,
  heroAif: `${AE}/getattachment/a4a62640-a2e2-4731-88e9-58efb4bd642c/Hero_AIF-Web-Header.jpg?lang=en-us`,
  heroLpp200: `${AE}/getattachment/fb8c4e6e-078d-434d-901b-bca764900058/Edited-LPP200-Banner.png?lang=en-us`,
  heroDefense: `${AE}/getattachment/0ccf2830-34d4-4f38-96ea-7fbb5595129b/hero-defence_5.jpg?lang=en-us`,
  productLpp300: `${AE}/getattachment/f2a6c598-d690-42e0-b8ca-91bfffda3f8d/LPP300-V1L.png?resizemode=force&maxsidesize=408`,
  productSlb1000: `${AE}/getattachment/55886147-1bb9-45c6-a3b4-3c28eb4eb461/SLB1000-V1A.png?resizemode=force&maxsidesize=408`,
  productAif: `${AE}/getattachment/1f1f5203-ffe7-48c7-b4fa-f3f9f1bc5ab3/AIF13_ang1_300.jpg?resizemode=force&maxsidesize=408`,
  productLpp200: `${AE}/getattachment/74237d19-1b79-48e0-b15a-e9b31de14d9a/LPP200-VF2.png?resizemode=force&maxsidesize=408`,
  appLifeScience: `${AE}/getattachment/4537fe32-d5ea-4d92-8330-5c01a57a728b/Life-Science-banner-image.jpg?resizemode=force&maxsidesize=500`,
  appInfusion: `${AE}/getattachment/33e0ef97-9cef-4af8-b1e7-c3358c7080a6/infusion_pumps-2-(2).jpg?resizemode=force&maxsidesize=500`,
  appDataCenter: `${AE}/getattachment/6e03fc07-5942-4cd5-9c5f-a8b2c03bb444/datacenter5.jpg?resizemode=force&maxsidesize=500`,
  appDefense: `${AE}/getattachment/369645fa-d0ae-496a-8e06-44cf9d5f2bd1/Mil-Aero-and-Transport.png?resizemode=force&maxsidesize=500`,
  newsSvc: `${AE}/getattachment/3a1bc135-48a0-470d-8125-f32339d1217f/SVCLB26-19.jpg?resizemode=force&maxsidesize=884`,
};

export const ytThumb = (id) => `https://img.youtube.com/vi/${id}/hqdefault.jpg`;
