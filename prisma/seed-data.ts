// Static reference data for prisma/seed.ts. SYNTHETIC / PLACEHOLDER content only (plan section 6).
// Group goal texts are the DRAFT texts from "Historia wersji oraz md/Wymagania/10_Tresci_robocze_PL_EN.md"
// (corrected PL, eGEDP 2026 EN), still awaiting HR approval for 2027 (Q-07). Every text starts with a
// draft marker line; remove the markers only once HR has approved the wording.

import type { GroupGoalType } from "../src/generated/prisma/client";
import { ROLE_DEVELOPMENT_AREAS } from "../src/domain/cycle-config";

export const DRAFT_MARKER_PL = "[PROJEKT - do akceptacji HR (Q-07)]";
export const DRAFT_MARKER_EN = "[DRAFT - for HR approval (Q-07)]";
export const TO_BE_DIRECTED = "(to be directed)";

const LEADERSHIP_PL = `Wzmacniamy w ArcelorMittal kulturę nastawioną na wyniki, tworząc, pielęgnując i podtrzymując różnorodne i inkluzywne środowisko pracy, w którym cenimy i rozwijamy pracowników bez względu na ich pochodzenie i doświadczenia, rasę, płeć czy orientację, tak aby każdy czuł się zachęcony i zmotywowany do jak najlepszego wkładu w realizację naszych celów strategicznych.
Wszyscy jesteśmy liderami w swoich obszarach, dlatego każdy z nas odpowiada za to, by działać i osiągać wyniki: dawać kolegom i zespołom swobodę działania, ufać, że podejmą właściwe decyzje, i rozliczać ich z wyników.
- Stawiać na pierwszym miejscu zdrowie, bezpieczeństwo i dobrostan wszystkich oraz dawać przykład, dbając o siebie i innych w duchu wzajemnej odpowiedzialności.
- Wyznaczać jasne kierunki i ambitne cele sobie i osobom wokół nas, zgodnie z kulturą zarządzania przez wyniki i procesem GEDP.
- Zapewniać inspirujące i skuteczne przywództwo i wsparcie, a także promować różnorodną, inkluzywną kulturę i przejrzystą komunikację w każdej sytuacji.
- Doceniać wysiłki ludzi i nagradzać znaczący wkład.
- Szukać możliwości nauki i rozwoju oraz zapewniać je sobie i innym.
- Budować i utrwalać kulturę etyki, uczciwości i rzetelności, zgodnie z programem zgodności (compliance) Grupy.
- Pokazywać i promować wzorowe zachowania, zarówno w firmie, jak i we wszystkich kontaktach z interesariuszami.`;

// Only the beginning (up to "across race,") is visible on the 2026 screenshot (IMG9); the rest is a
// reconstruction from the PL text and must be replaced by the eGEDP original.
const LEADERSHIP_EN_RECONSTRUCTION_NOTE = `[Text after "across race," is a reconstruction - HR to verify against eGEDP]`;
const LEADERSHIP_EN = `Strengthen the performance driven culture in ArcelorMittal, by creating, nurturing and sustaining a diverse and inclusive culture where we value and develop employees of all backgrounds and experiences across race, gender and orientation, so that everyone feels encouraged and motivated to contribute their best to the achievement of our strategic goals.
As we are all leaders in our own areas, it is the responsibility of each of us to act and deliver, empowering our colleagues and teams to act, trusting them to make the right decisions and holding them accountable for delivery.
- Put the health, safety and wellbeing of everyone first and lead by example, caring for ourselves and others in an interdependent way.
- Set clear direction and ambitious goals for ourselves and those around us, in line with the performance management culture and the GEDP process.
- Provide inspiring and effective leadership and support, and promote a diverse, inclusive culture and transparent communication in every situation.
- Recognize people's efforts and reward meaningful contributions.
- Seek and provide learning and development opportunities for ourselves and others.
- Establish and embed a culture of ethics, honesty and integrity, in line with the Group compliance program.
- Demonstrate and promote exemplary behavior, both within the company and in all interactions with stakeholders.`;

const VALUES_PL = `1 Bezpieczeństwo - Konsekwentnie przestrzega zasad bezpieczeństwa, z wyprzedzeniem rozpoznaje potencjalne zagrożenia i ogranicza je, aktywnie promuje kulturę bezpieczeństwa i dobrostanu.
2 Jakość - Wykonuje pracę na wyjątkowo wysokim poziomie, z minimalną liczbą błędów, dąży do ciągłego doskonalenia i zachęca współpracowników do przestrzegania standardów jakości.
3 Zrównoważony rozwój - Aktywnie poszukuje zrównoważonych rozwiązań, ogranicza marnotrawstwo i odpady oraz promuje inicjatywy na rzecz zrównoważonego rozwoju.
4 Przywództwo - Działa zgodnie z kulturą etyki, uczciwości i rzetelności, skutecznie poprawia wyniki zespołu i procesów, inspiruje i motywuje innych do realizacji celów organizacji.`;

const VALUES_EN = `1 Safety - Consistently adheres to safety protocols, proactively identifies and mitigates potential hazards, actively promotes safety and wellbeing culture
2 Quality - Delivers work of exceptional quality with minimal errors, seeks continuous improvement and encourages quality standards among peers
3 Sustainability - Actively seeks sustainable practices, minimizes waste and promotes sustainable initiatives.
4 Leadership - Acts in alignment with a culture of ethics, honesty and integrity, effectively drives team/process performance, inspires and motivates others to deliver organizational goals`;

// The source material has no PL text; this is a new draft translation.
const BHP_PL = `Aby zbliżać się do celu zero wypadków i zdarzeń śmiertelnych oraz stawiać dobrostan na pierwszym miejscu, każdy pracownik musi ustalić jedno osobiste zobowiązanie w zakresie BHP na dany rok.
Możesz zainspirować się poniższymi przykładami:
- Uwzględniać BHP we wszystkich projektach i inicjatywach, w kontaktach z wykonawcami i dostawcami oraz w negocjacjach dotyczących działalności ArcelorMittal.
- Zgłaszać złe samopoczucie, stres lub nadmierną presję oraz zwracać uwagę na samopoczucie współpracowników i potencjalne zagrożenia.
- Uważnie obserwować otoczenie i wychwytywać potencjalne zagrożenia, które mogą dotknąć współpracowników.
- Rozpoznawać zagrożenia związane z ruchem pojazdów, zapinać pasy bezpieczeństwa, dbać o dobrą widoczność, sprawdzać hamulec postojowy i przestrzegać rozdzielenia ruchu pieszego i kołowego.
- Zgłaszać uszkodzone lub niesprawne urządzenia zabezpieczające; jeśli trzeba je obejść, uzyskać pisemną zgodę przełożonego i przeprowadzić analizę ryzyka.
- Stosować wszystkie środki ograniczania ryzyka wskazane w analizie ryzyka dla wykonywanej pracy i w standardowych procedurach operacyjnych, a w razie potrzeby uzyskiwać pozwolenia na pracę.
- Dbać o zdrowie psychiczne: robić regularne przerwy i w razie potrzeby szukać wsparcia.
- Włączyć aktywność fizyczną do codziennego planu dnia.
- Dbać o bezpieczeństwo współpracowników, natychmiast zgłaszać niebezpieczne zachowania lub warunki i zachęcać innych do tego samego.`;

// eGEDP 2026 text with the minor grammar fixes listed in file 10 (block 3), which HR may reject.
const BHP_EN = `To support our journey to zero accidents and fatalities and to prioritize wellbeing, every employee must set one health and safety personal commitment for the year.
Feel free to take inspiration from the following examples:
- Consider health and safety (H&S) in all projects and initiatives, interactions with contractors and suppliers, and/or negotiations affecting ArcelorMittal's operations.
- Speak up if feeling unwell, stressed, or under pressure, and remain vigilant for colleagues' wellbeing and potential hazards.
- Actively observe my surroundings and be vigilant for any potential hazards that could affect my colleagues.
- Identify vehicle hazards, wear a seatbelt, ensure visibility, check the parking brake, and maintain pedestrian-vehicle separation.
- Report damaged or malfunctioning safety devices; if overriding, obtain written approval from the leader and conduct a risk analysis.
- Follow all risk controls outlined in the job risk analysis and Standard Operating Practices, obtaining work permits as required.
- Prioritize mental health by taking regular breaks and seeking support when needed.
- Incorporate physical activity into daily routines.
- Care for colleagues' safety and immediately report unsafe behavior or conditions, encouraging others to do the same.`;

export const GROUP_GOAL_TEMPLATES: ReadonlyArray<{
  type: GroupGoalType;
  sortOrder: number;
  contentPl: string;
  contentEn: string;
}> = [
  {
    type: "PRZYWODZTWO",
    sortOrder: 1,
    contentPl: `${DRAFT_MARKER_PL}\n${LEADERSHIP_PL}`,
    contentEn: `${DRAFT_MARKER_EN} ${LEADERSHIP_EN_RECONSTRUCTION_NOTE}\n${LEADERSHIP_EN}`,
  },
  { type: "WARTOSCI", sortOrder: 2, contentPl: `${DRAFT_MARKER_PL}\n${VALUES_PL}`, contentEn: `${DRAFT_MARKER_EN}\n${VALUES_EN}` },
  { type: "BHP", sortOrder: 3, contentPl: `${DRAFT_MARKER_PL}\n${BHP_PL}`, contentEn: `${DRAFT_MARKER_EN}\n${BHP_EN}` },
];

// Seeded into every cycle in this order (sort_order 1..n); HR reorders them per cycle (HR-05).
export const TARGET_TYPES = [
  { code: "LICZBA", namePl: "Liczba", nameEn: "Number", isNumeric: true },
  { code: "TEKST", namePl: "Tekst", nameEn: "Text", isNumeric: false },
  { code: "PROCENT", namePl: "Procent", nameEn: "Percent", isNumeric: true },
  { code: "TONY", namePl: "Tony", nameEn: "Tons", isNumeric: true },
  { code: "EURO", namePl: "Euro", nameEn: "Euro", isNumeric: true },
  { code: "USD", namePl: "Dolar USD", nameEn: "US Dollar", isNumeric: true },
  // v2-02 (Q-06); existing cycles get it from migration 20261208090000_target_type_pln.
  { code: "PLN", namePl: "Złoty (PLN)", nameEn: "Polish zloty (PLN)", isNumeric: true },
] as const;

// Placeholder competency catalogue until HR delivers the real one.
export const COMPETENCIES = [
  { namePl: "Odwaga do kwestionowania", nameEn: "Courage to Challenge" },
  { namePl: "Innowacyjność", nameEn: "Innovation" },
  { namePl: "Rozwijanie kultury bezpieczeństwa", nameEn: "Advance Safety Culture" },
  { namePl: "Kompetencje funkcjonalne BHP", nameEn: "H&S Functional Capabilities" },
] as const;

// v2-07: "Obecna rola" and "Przyszła rola" in every cycle (src/domain/cycle-config.ts).
export const DEVELOPMENT_AREAS = ROLE_DEVELOPMENT_AREAS;

export const CONTENT_BLOCK_KEYS = ["KOMUNIKAT_STARTOWY", "TEKST_POWITALNY"] as const;

export const FIRST_NAMES = [
  "Anna", "Piotr", "Katarzyna", "Tomasz", "Magdalena", "Paweł", "Agnieszka", "Michał", "Joanna", "Krzysztof",
  "Ewa", "Marcin", "Monika", "Łukasz", "Barbara", "Jakub", "Aleksandra", "Grzegorz", "Natalia", "Adam",
] as const;

export const LAST_NAMES = [
  "Nowak", "Kowalczyk", "Wiśniewski", "Wójcik", "Kamiński", "Lewandowski", "Zieliński", "Szymański", "Woźniak", "Dąbrowski",
  "Kozłowski", "Jankowski", "Mazur", "Krawczyk", "Piotrowski", "Grabowski", "Pawlak", "Michalski", "Król", "Wieczorek",
] as const;

export const DEPARTMENTS = ["Produkcja", "Utrzymanie ruchu", "Finanse", "HR", "Logistyka"] as const;
export const LOCATIONS = ["Kraków", "Dąbrowa Górnicza", "Sosnowiec", "Świętochłowice"] as const;

// Synthetic 2026 performance goals used for the "copy from previous year" scenario.
export const SAMPLE_PERFORMANCE_GOALS = [
  { title: "Obniżenie zużycia energii na linii", measures: "Zużycie MWh na tonę", targetCode: "PROCENT", targetValue: "5" },
  { title: "Zwiększenie produkcji wyrobów płaskich", measures: "Tony w roku", targetCode: "TONY", targetValue: "12000" },
  { title: "Ograniczenie kosztów utrzymania", measures: "Oszczędność w EUR", targetCode: "EURO", targetValue: "50000" },
  { title: "Wdrożenie nowej procedury odbioru", measures: "Procedura zatwierdzona", targetCode: "TEKST", targetValue: "Procedura opublikowana w systemie" },
  { title: "Skrócenie przestojów nieplanowanych", measures: "Liczba godzin przestoju", targetCode: "LICZBA", targetValue: "120" },
  { title: "Rozliczenie projektu inwestycyjnego", measures: "Budżet w USD", targetCode: "USD", targetValue: "200000" },
] as const;
