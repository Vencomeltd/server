// Each category page can carry its own FAQ list, set by an admin. Anything
// sent from the admin form is trimmed and limited here before it is saved,
// so an empty row or a very long answer never reaches a public page.
const MAX_FAQS = 20;
const MAX_QUESTION = 200;
const MAX_ANSWER = 1500;

function cleanFaqs(input) {
  if (!Array.isArray(input)) return [];
  return input
    .map((item) => ({
      question: String(item?.question ?? "").trim().slice(0, MAX_QUESTION),
      answer: String(item?.answer ?? "").trim().slice(0, MAX_ANSWER),
    }))
    .filter((item) => item.question && item.answer)
    .slice(0, MAX_FAQS);
}

module.exports = { cleanFaqs, MAX_FAQS, MAX_QUESTION, MAX_ANSWER };
