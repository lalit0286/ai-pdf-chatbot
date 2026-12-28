// The documents and questions `pnpm retrieval:calibrate` measures with.
// Short original texts on four unrelated subjects, and questions of four
// kinds. Answerable questions avoid the documents' own wording where
// possible, as real questions do.

export interface CalibrationDocument {
  name: string;
  pages: string[];
}

export type CalibrationQuestion =
  /** Answered by one page: "name/page". */
  | { question: string; answer: string }
  /** On a document's subject, but the documents do not answer it. */
  | { question: string; kind: "near_miss" }
  /** Asks about the whole document rather than something in it. */
  | { question: string; kind: "summary" }
  /** About nothing in the documents. */
  | { question: string; kind: "unrelated" };

export const CALIBRATION_DOCUMENTS: CalibrationDocument[] = [
  {
    name: "coffee",
    pages: [
      "Choosing a grind size. Grind size controls how quickly water extracts flavour from coffee. A fine grind exposes more surface area, so extraction is fast; a coarse grind slows it down. French press and cold brew need a coarse grind, similar to sea salt. Pour-over cones work best with a medium-fine grind. Espresso needs a very fine grind, close to powdered sugar. If the cup tastes sour and thin, grind finer. If it tastes bitter or harsh, grind coarser.",
      "Water temperature and quality. Brew with water between 90 and 96 degrees Celsius. Water that is too cool under-extracts and tastes flat; boiling water can scorch delicate light roasts. Very hard water leaves scale and mutes acidity, while distilled water extracts poorly. A brew ratio of 1 gram of coffee to 16 grams of water is a reliable starting point.",
      "Storing coffee beans. Roasted beans stay at their best for two to four weeks after the roast date. Keep beans in an opaque, airtight container at room temperature, away from the stove and sunlight. Do not keep the daily supply in the refrigerator: condensation forms each time the cold container is opened. Freezing works for long storage in small sealed portions.",
      "Troubleshooting espresso shots. A double shot uses about 18 grams of coffee and yields about 36 grams of liquid in 25 to 30 seconds. If the shot runs too fast and tastes sour, the grind is too coarse. If it drips slowly and tastes bitter, the grind is too fine. Channeling shows up as spurts and pale streaks; distribute the grounds evenly before tamping.",
    ],
  },
  {
    name: "lease",
    pages: [
      "Rent and payment. The tenant shall pay a monthly rent of 1,450 euros on or before the first day of each month by bank transfer. A late fee of 35 euros applies to any payment received after the fifth day of the month. Rent may be increased once every twelve months with at least two months' written notice.",
      "Security deposit. The tenant pays a deposit equal to two months' rent before moving in. The landlord returns the deposit within thirty days after the tenancy ends, minus the cost of repairing damage beyond normal wear and tear, with an itemised list of deductions.",
      "Ending the tenancy. Either party may end this agreement by giving three months' written notice. The tenant may end it early with one month's notice if they find a replacement tenant approved by the landlord. On leaving, the tenant returns all keys and leaves the flat clean.",
      "Pets and alterations. The tenant may keep one cat or one small dog with the landlord's written consent. The tenant must not paint walls, drill into tiles or change the locks without permission. Small picture hooks are allowed.",
    ],
  },
  {
    name: "bike",
    pages: [
      "Tyre pressure. Check tyre pressure weekly with a gauge. Road tyres usually run between 80 and 100 psi, mountain bike tyres between 25 and 35 psi. The recommended range is printed on the tyre sidewall. Lower pressure gives more grip and comfort; higher pressure rolls faster but feels harsher.",
      "Fixing a flat tyre. Shift to the smallest rear cog, open the brake and remove the wheel. Use tyre levers to lift one side of the tyre off the rim and pull out the inner tube. Find the hole by pumping air in and listening, check the inside of the tyre for thorns or glass, then fit a new tube or patch the old one.",
      "Chain care. Clean and lubricate the chain every 200 to 300 kilometres, or after riding in rain. Apply one drop of lubricant to each roller while turning the pedals backwards, then wipe off the excess. Replace the chain when a chain checker shows 0.5 percent wear, to protect the cassette.",
      "Brake adjustment. If the brake lever pulls almost to the handlebar, the pads are worn or the cable has stretched. Turn the barrel adjuster anticlockwise to take up slack. Replace rim brake pads when the grooves are gone, and disc pads when less than 1 millimetre of material is left.",
    ],
  },
  {
    name: "travel",
    pages: [
      "Booking travel. Employees book all business trips through the company travel portal at least fourteen days in advance. Economy class is required for flights under six hours. Business class may be approved by a director for longer flights.",
      "Hotels and meals. Hotel costs are reimbursed up to 180 euros per night in major cities and 120 euros elsewhere. The daily meal allowance is 55 euros. Alcohol is not reimbursed. Keep itemised receipts for every expense over 10 euros.",
      "Submitting expenses. Submit expense claims within thirty days of returning, with scanned receipts attached. Claims are reviewed by your manager and paid with the next monthly salary. Lost receipts require a signed explanation form.",
    ],
  },
];

const answer = (question: string, page: string): CalibrationQuestion => ({
  question,
  answer: page,
});
const near = (question: string): CalibrationQuestion => ({ question, kind: "near_miss" });
const summary = (question: string): CalibrationQuestion => ({ question, kind: "summary" });
const unrelated = (question: string): CalibrationQuestion => ({ question, kind: "unrelated" });

export const CALIBRATION_QUESTIONS: CalibrationQuestion[] = [
  answer("why does my coffee taste sour?", "coffee/1"),
  answer("my french press coffee is bitter, should I change the grind?", "coffee/1"),
  answer("what water temperature is best for brewing?", "coffee/2"),
  answer("is distilled water good for coffee?", "coffee/2"),
  answer("can I keep beans in the fridge?", "coffee/3"),
  answer("how long do roasted beans stay fresh?", "coffee/3"),
  answer("my espresso shot runs too quickly", "coffee/4"),
  answer("what are the spurts and pale streaks in my shot?", "coffee/4"),
  answer("how much is the monthly rent?", "lease/1"),
  answer("what happens if I pay rent late?", "lease/1"),
  answer("can the rent go up?", "lease/1"),
  answer("Quel est le loyer mensuel ?", "lease/1"),
  answer("when will I get my deposit back?", "lease/2"),
  answer("what can be deducted from my deposit?", "lease/2"),
  answer("how much notice do I have to give before moving out?", "lease/3"),
  answer("can I leave before the contract ends?", "lease/3"),
  answer("am I allowed to have a dog in the apartment?", "lease/4"),
  answer("may I paint the bedroom?", "lease/4"),
  answer("what pressure should I pump my tyres to?", "bike/1"),
  answer("mtb tyre psi", "bike/1"),
  answer("how do I repair a puncture?", "bike/2"),
  answer("what to do with a flat", "bike/2"),
  answer("how often should I oil the chain?", "bike/3"),
  answer("when should I replace my chain?", "bike/3"),
  answer("¿Cada cuánto hay que lubricar la cadena?", "bike/3"),
  answer("my brakes feel spongy and the lever goes too far", "bike/4"),
  answer("disc pads replacement", "bike/4"),
  answer("can I fly business class?", "travel/1"),
  answer("how far ahead must I book a flight for work?", "travel/1"),
  answer("what is the hotel limit per night?", "travel/2"),
  answer("food allowance per day when travelling", "travel/2"),
  answer("is wine with dinner covered on a work trip?", "travel/2"),
  answer("how do I get reimbursed for expenses?", "travel/3"),
  answer("I lost a receipt, what now?", "travel/3"),

  near("what is the caffeine content of decaf coffee?"),
  near("what is the best espresso machine to buy?"),
  near("what is the boiling point of water on Mount Everest?"),
  near("who is the landlord's insurance provider?"),
  near("can the landlord enter the flat without notice?"),
  near("recommend a good mortgage rate"),
  near("how do I true a buckled wheel?"),
  near("how to change a car tyre"),
  near("is there a per diem for train travel in Japan?"),
  near("how do I file my taxes?"),

  summary("what is this document about?"),
  summary("summarise the main points"),

  unrelated("who won the 1998 football world cup?"),
  unrelated("who won the 2010 tour de france?"),
  unrelated("what is the capital of Australia?"),
  unrelated("what is the GDP of France?"),
  unrelated("how do I bake sourdough bread?"),
  unrelated("explain quantum entanglement"),
  unrelated("what are the side effects of ibuprofen?"),
  unrelated("write a python function to reverse a list"),
  unrelated("translate good morning into German"),
  unrelated("what time is it in Tokyo?"),
  unrelated("what's the weather tomorrow?"),
  unrelated("how many legs does a spider have?"),
  unrelated("best running shoes for marathons"),
  unrelated("tell me a joke"),
  unrelated("hello"),
  unrelated("asdf qwerty"),
];
