import { useSeo } from '@/lib/seo';
import type { ReactNode } from 'react';

const CONTACT_EMAIL = 'contact@usadailynews.space';

function PageShell({ eyebrow, title, description, url, children, seoTitle }: {
  eyebrow: string; title: string; description: string; url: string; children: ReactNode; seoTitle?: string;
}) {
  useSeo({ title: seoTitle || title, description, url });
  return (
    <article className="mx-auto w-full max-w-3xl px-4 py-12">
      <p className="text-sm font-semibold uppercase tracking-widest text-red-700">{eyebrow}</p>
      <h1 className="mt-2 text-4xl font-serif font-bold text-gray-900">{title}</h1>
      <div className="mt-6 space-y-7 text-base leading-relaxed text-gray-700">{children}</div>
    </article>
  );
}

export function AboutPage() {
  return (
    <PageShell eyebrow="Who we are" title="About USA Daily News"
      seoTitle="About USA Daily News | Coverage & Editorial Standards"
      description="Learn about USA Daily News, our US and world coverage, how we use sources and AI-assisted tools, and how readers can contact us or request corrections."
      url="https://usadailynews.space/about">
      <p>USA Daily News is a digital publication covering news and developing stories across the United States and around the world, including politics, business, technology, culture, weather and sports.</p>
      <p>Our coverage includes US politics and government, business and the economy, technology and science, culture, weather and sports. We also cover international developments when available reporting shows a meaningful connection to the United States or US readers.</p>
      <section><h2 className="text-xl font-semibold text-gray-900">How we publish</h2>
        <p>USA Daily News publishes original articles written specifically for our readers. We develop each article in our own language and structure using available source material, which may include official statements, public records, primary documents and reporting by other publishers. Digital tools, including AI-assisted tools, may support research and drafting.</p>
        <p>Our articles are original in their wording, organization and presentation. Some stories rely on information first reported by other publishers or institutions; when that happens, we aim to credit and link to the source so readers can consult the original reporting. Original writing does not mean we personally witnessed every event or independently originated every fact.</p>
        <p>When a story is based mainly on one publisher's report, our editorial approach is to identify that publisher and link to its reporting. A headline, social media post or search trend alone is not enough evidence to establish a news event.</p>
      </section>
      <section><h2 className="text-xl font-semibold text-gray-900">Accuracy, updates and corrections</h2>
        <p>We aim to explain what is supported by available sources and distinguish confirmed details from information that remains unclear. Coverage of developing events may change when new statements, documents or reliable reporting become available.</p>
        <p>Readers can flag possible errors, missing context or broken source links. We review correction messages against the information available and may correct or clarify an article when a material error is confirmed. Read our <a className="font-semibold text-red-700 underline" href="/editorial-policy">Editorial Policy</a> and <a className="font-semibold text-red-700 underline" href="/corrections">Corrections Policy</a> for more detail.</p>
      </section>
      <p>Questions, feedback or news tips? Email <a className="font-semibold text-red-700 underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.</p>
    </PageShell>
  );
}

export function EditorialPolicyPage() {
  return (
    <PageShell eyebrow="Our standards" title="Editorial Policy"
      description="Read the USA Daily News editorial standards for sourcing, AI-assisted content, accuracy, attribution and updates."
      url="https://usadailynews.space/editorial-policy">
      <p>USA Daily News publishes original articles written in our own language and structure, using available source material to explain news and developing stories. We aim to make the source of reported information as transparent as possible.</p>
      <section><h2 className="text-xl font-semibold text-gray-900">Sources and attribution</h2>
        <p>We use published reports, official statements, public information, primary documents and other available source material to research and develop original articles. When information first reported by another publisher informs a story, we aim to identify and link to that source so readers can consult the original reporting and context.</p>
      </section>
      <section><h2 className="text-xl font-semibold text-gray-900">AI-assisted publishing</h2>
        <p>Automated systems and AI-assisted tools may be used to identify, organize, summarize and prepare content. These tools can make mistakes. The presence of an article on this website should not be taken as a guarantee that every detail has been independently verified by a human editor.</p>
      </section>
      <section><h2 className="text-xl font-semibold text-gray-900">Accuracy and updates</h2>
        <p>We seek to represent source material fairly, avoid presenting unconfirmed claims as established facts, and update or correct content when reliable information shows that a material detail is wrong. Developing stories may change as new information becomes available.</p>
      </section>
      <section><h2 className="text-xl font-semibold text-gray-900">Original writing and reporting limits</h2>
        <p>Our articles are original in their wording, organization and presentation, but original writing should not be mistaken for eyewitness or exclusive reporting unless a story explicitly says so and the evidence supports that claim. A story may rely on facts first reported by another publisher or institution, which we aim to credit and link. We do not promise that every story will be exhaustive or free from error. This policy describes our intended publishing approach and may be updated as our processes evolve.</p>
      </section>
      <p>To raise a concern about a story, email <a className="font-semibold text-red-700 underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> and include the article link and supporting information.</p>
    </PageShell>
  );
}

export function CorrectionsPolicyPage() {
  return (
    <PageShell eyebrow="Accuracy matters" title="Corrections Policy"
      description="How to report an error and how USA Daily News reviews and corrects inaccurate or incomplete information."
      url="https://usadailynews.space/corrections">
      <p>We want readers to be able to rely on the information and source links presented on USA Daily News. If you believe an article contains a factual error, misleading wording or incorrect attribution, please tell us.</p>
      <section><h2 className="text-xl font-semibold text-gray-900">How to request a correction</h2>
        <p>Email <a className="font-semibold text-red-700 underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. Include the article URL, the exact statement you believe is incorrect, what you believe the correct information should be, and links to reliable supporting sources or documents.</p>
      </section>
      <section><h2 className="text-xl font-semibold text-gray-900">How we review reports</h2>
        <p>We assess the information provided and compare it with the available source material. If a material error is confirmed, we may correct the article, clarify the wording, update its source attribution or remove content when appropriate. A correction request is not automatically accepted; claims are assessed against the evidence available.</p>
      </section>
      <section><h2 className="text-xl font-semibold text-gray-900">Updates to developing stories</h2>
        <p>When a developing story changes, an article may be updated to reflect newer information. We aim not to leave outdated or disproven claims presented as current facts.</p>
      </section>
      <p>Please use the subject line “Correction request” to help us identify your message.</p>
    </PageShell>
  );
}

export function PrivacyPolicyPage() {
  return (
    <PageShell eyebrow="Your information" title="Privacy Policy"
      description="How USA Daily News handles analytics, advertising, article readership, reader polls, weather location data and messages."
      url="https://usadailynews.space/privacy-policy">
      <p>This policy explains how information may be collected, used and shared when you visit usadailynews.space or contact USA Daily News. Last updated: November 28, 2026.</p>

      <section><h2 className="text-xl font-semibold text-gray-900">Information collected and how it is used</h2>
        <p><strong>Website analytics.</strong> We use Google Analytics with measurement ID G-TFRVMNHY20 to understand visits, page views and website use. Analytics may process page addresses, referrers, approximate location derived from network information, device and browser details, interaction events, cookies and online identifiers. Google processes information under its own terms and policies.</p>
        <p><strong>Article readership measurement.</strong> When an article is opened, the browser may create and store a random identifier in local storage and send it with the article identifier to our Supabase database. We use this pseudonymous identifier to count article reads and support the Trending Now feature. It is not designed to identify a reader by name or email address. Automated visitors are excluded where our browser checks identify them as such.</p>
        <p><strong>Reader polls.</strong> If you use a reader poll, a random browser identifier and your selected poll option may be stored in local storage and submitted to Supabase. We use this information to record poll responses and help prevent repeat votes. Poll responses are not intended to identify you by name.</p>
        <p><strong>Weather features.</strong> The weather page can use your device location if you grant the browser permission, or a city you search for or select. Coordinates and the selected location may be saved in your browser's local storage so the page can remember the location for later forecasts. Weather requests are sent to Open-Meteo, which processes the location information needed to return forecasts and air-quality information.</p>
        <p><strong>Messages.</strong> If you email us, we receive the information you choose to send, such as your email address, message, attachments and links. We use it to respond to enquiries, review news tips and assess correction requests.</p>
      </section>

      <section><h2 className="text-xl font-semibold text-gray-900">Cookies, local storage and similar technologies</h2>
        <p>USA Daily News and service providers may use cookies, browser local storage, web beacons, pixels or similar technologies. These technologies support analytics, advertising, article readership measurement, poll preferences and saved weather locations. You can manage or clear cookies and local storage through your browser settings. Blocking or clearing them may affect saved preferences, poll participation, analytics or some website features.</p>
      </section>

      <section><h2 className="text-xl font-semibold text-gray-900">Advertising and Google AdSense</h2>
        <p>This website may display advertisements through Google AdSense. When advertisements are served, Google and other third-party vendors may use cookies, web beacons, IP addresses, device identifiers or similar technologies to deliver and measure ads, limit repeated ads, detect invalid activity and, where permitted by your settings and applicable consent requirements, personalize advertising.</p>
        <p>Third-party vendors, including Google, may use cookies to serve ads based on a user's previous visits to this website or other websites. Google's use of advertising cookies enables Google and its partners to serve ads based on visits to this site and/or other sites on the internet. Other advertising technology providers or ad networks may also process information when they are enabled to serve ads on this website.</p>
        <p>You can turn off Google's use of personalized advertising by visiting <a className="font-semibold text-red-700 underline" href="https://adssettings.google.com/" target="_blank" rel="noopener noreferrer">Google Ads Settings</a>. You can also find information about opting out of some third-party vendors' personalized advertising at <a className="font-semibold text-red-700 underline" href="https://www.aboutads.info/choices/" target="_blank" rel="noopener noreferrer">AboutAds.info</a>. These choices affect personalized advertising; they do not necessarily stop all advertisements from appearing.</p>
        <p>For information about how Google uses information from sites and apps that use its services, see <a className="font-semibold text-red-700 underline" href="https://policies.google.com/technologies/partner-sites" target="_blank" rel="noopener noreferrer">How Google uses data when you use our partners' sites or apps</a>. The advertising vendors and consent choices available may depend on the advertising services and settings enabled for this website.</p>
      </section>

      <section><h2 className="text-xl font-semibold text-gray-900">Service providers and external websites</h2>
        <p>Cloudflare helps deliver and protect the website and may process technical request information, including IP addresses, browser details and security or diagnostic data. Supabase provides database services used to store article content and the readership and poll records described above. Google provides analytics and may provide advertising services. Open-Meteo provides weather and air-quality data. These providers process information under their own terms and privacy policies.</p>
        <p>Articles and site features may link to external websites, social networks, podcast platforms or other services. Those sites operate under their own privacy policies and practices; review their policies before providing information to them.</p>
      </section>

      <section><h2 className="text-xl font-semibold text-gray-900">Your choices and privacy requests</h2>
        <p>You can control browser cookies and local storage through your browser, deny or withdraw browser permission for device location, and choose not to submit a reader poll or email us. You can manage Google's personalized advertising through the settings linked above. To ask a question about information handled by USA Daily News or submit a privacy request, email <a className="font-semibold text-red-700 underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. We may need enough information to locate and assess a request.</p>
        <p>Privacy and consent requirements can vary depending on where you access the website. Where a consent choice is presented for advertising or other technologies, use the controls shown to make or update your choice.</p>
      </section>

      <section><h2 className="text-xl font-semibold text-gray-900">Changes and contact</h2>
        <p>We may update this policy when our website, service providers or data practices change. For privacy questions, contact <a className="font-semibold text-red-700 underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.</p>
      </section>
      <p>This policy describes the website's current features and intended practices. It is not legal advice and should be reviewed as the site and applicable requirements change.</p>
    </PageShell>
  );
}
