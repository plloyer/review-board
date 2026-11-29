"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Questions = require("../shared/questions");
const valid = "Question : Valides-tu cet affichage ?\nA : Garder cet affichage.\nB : Garder le précédent.\nRecommandation : Je recommande A pour sa lisibilité.\nConséquence : Le prochain écran utilise cet affichage.";

test("one owner decision retains explicit choices, recommendation and consequence", () => {
  const result = Questions.requireDecision(valid);
  assert.equal(result.question, "Valides-tu cet affichage ?");
  assert.equal(result.options.length, 2);
  assert.match(result.consequence, /prochain écran/);
});

test("missing, two decisions and technical progress cannot enter Questions", () => {
  for (const text of ["Je compare les deux erreurs.", valid.replace("Valides-tu cet affichage ?", "Valides-tu cet affichage ? Autorises-tu cette dépense ?"),
    valid.replace("Valides-tu cet affichage ?", "Le traitement est-il encore en cours ?"),
    valid.replace("Valides-tu cet affichage ?", "Valides-tu cet affichage et autorises-tu cette dépense ?")]) {
    assert.throws(() => Questions.requireDecision(text), /OWNER DECISION REQUIRED/);
  }
});

test("the existing text/options API stays usable for a single owner approval", () => {
  const result = Questions.requireDecision("Je recommande OUI.", ["OUI", "NON"], "On accepte cet affichage ?");
  assert.equal(result.legacy, true);
  assert.equal(result.consequence, "");
});

test("a later owner answer makes a previous question historical", () => {
  const msg = { direction: "human", thread: [{ from: "agent", kind: "question", text: valid }, { from: "human", text: "A" }] };
  assert.equal(Questions.latest(msg), null);
});

module.exports.validQuestion = valid;

test("presentation retains the explanation and uploaded images after provenance without polluting decision fields", () => {
  const introduction = "The save window now keeps its heading above the list.\n\nThe selected row stays highlighted.";
  const image = '![After](/api/image?path=%2Fproof%2Fafter.png "The selected save row")';
  for (const newline of ["\n", "\r\n"]) {
    const result = Questions.requireDecision(`${introduction}\n\n${valid}\n\nPosted by: test-host\n\n${image}`.replace(/\n/g, newline));
    assert.equal(result.explanation.replace(/\r/g, ""), introduction);
    assert.equal(result.attachments, image);
    assert.equal(result.consequence, "Le prochain écran utilise cet affichage.");
    assert.doesNotMatch(JSON.stringify(result), /Posted by|test-host/);
  }
});

test("standalone images before or after the decision are presentation, not answer text", () => {
  const image = '![Proof](/api/image?path=proof.png "What the window shows")';
  for (const body of [`${image}\n\n${valid}`, `${valid}\n\n${image}`, `${valid}\n\n${image}`.replace(/\n/g, "\r\n")]) {
    const result = Questions.requireDecision(body);
    assert.equal(result.attachments, image);
    assert.equal(result.explanation, "");
    assert.equal(result.consequence, "Le prochain écran utilise cet affichage.");
  }
});

test("latest identifies the active question across later updates and does not select older context", () => {
  const result = Questions.latest({ direction: "human", thread: [
    { from: "agent", kind: "question", text: `Old context.\n\n${valid}` },
    { from: "human", text: "Please explain." },
    { from: "agent", kind: "question", text: `Current context.\n\n${valid}` },
    { from: "agent", kind: "update", text: "A later log entry." },
  ] });
  assert.equal(result.explanation, "Current context.");
  assert.equal(result.threadIndex, 2);
  assert.equal(Questions.latest({ direction: "agent", kind: "question", context: valid }).threadIndex, -1);
});

test("review probes: technical adjectives, bundled choices and Details cannot invent decisions", () => {
  for (const question of ["Le test de hash est-il valide ?", "Is the build acceptable after the rerun ?",
    "Valides-tu le texte ainsi que le nouveau cadre et la couleur ?", "Valides-tu le texte, tu choisis aussi le cadre ?"]) {
    assert.throws(() => Questions.requireDecision(valid.replace("Valides-tu cet affichage ?", question)), /OWNER DECISION REQUIRED/);
  }
  const notesAsChoices = "Question : Valides-tu cet affichage ?\nRecommandation : Garder cet affichage.\nConséquence : La partie utilise cet affichage.\nDétails :\na. relancé le test\nb. capture refaite";
  assert.throws(() => Questions.requireDecision(notesAsChoices), /distinct possible answers/);
});

test("review probes: common French owner choices are accepted without keyword adjectives", () => {
  for (const question of ["On publie la nouvelle version sur Steam ce soir ?", "Veux-tu qu'on lance la partie à trois ce soir ?", "Quel cadre mettre autour des portraits ?"]) {
    assert.equal(Questions.requireDecision(valid.replace("Valides-tu cet affichage ?", question)).question, question);
  }
});

test("known closure counterexamples cannot bundle a second decision", () => {
  for (const question of ["Valides-tu le texte; tu choisis le cadre ?", "Valides-tu le texte / choisis-tu le cadre ?",
    "Valides-tu le texte plus le cadre ?", "Valides-tu le texte également le cadre ?"]) {
    assert.throws(() => Questions.requireDecision(valid.replace("Valides-tu cet affichage ?", question)), /OWNER DECISION REQUIRED/);
  }
  assert.equal(Questions.requireDecision(valid.replace("Valides-tu cet affichage ?", "Veux-tu plus de contraste ?")).question, "Veux-tu plus de contraste ?");
});

test("a refused opening names the accepted verbs and one valid example", () => {
  const refused = Questions.requireDecision.bind(null, valid.replace("Valides-tu cet affichage ?", "Est-ce que cet affichage te convient ?"));
  assert.throws(refused, /ask one owner choice or approval: open the Question with Valides-tu, Acceptes-tu.*Question : Valides-tu cet affichage \? OUI ou NON/);
  assert.throws(() => Questions.requireDecision(valid.replace("Valides-tu cet affichage ?", "Valides-tu cet affichage et autorises-tu cette dépense ?")),
    /ask one owner choice or approval: one decision only/);
  const example = "Question : Valides-tu cet affichage ? OUI ou NON\nRecommandation : OUI.\nConséquence : il reste.";
  assert.equal(Questions.requireDecision(example).question, "Valides-tu cet affichage ?");
});

// PL (2026-11-29): an A-E question that allowed several answers gave him no way to pick several.
const three = (modeLine) => `Question : Quelles améliorations veux-tu garder ?\n${modeLine}A : Les ombres des arbres.\nB : La brume au loin.\nC : Les reflets sur l'eau.\nRecommandation : A et C.\nConséquence : Chaque amélioration cochée reste dans le jeu.`;

test("three or more answers must say whether he picks one or several", () => {
  assert.throws(() => Questions.requireDecision(three("")), /three or more answers: .*une seule réponse.*plusieurs réponses possibles/);
  assert.throws(() => Questions.requireDecision(three("Une seule réponse. Plusieurs réponses possibles.\n")), /one answer mode only/);
  assert.equal(Questions.requireDecision(three("Une seule réponse.\n")).mode, "single");
  assert.equal(Questions.requireDecision(three("plusieurs reponses possibles\n")).mode, "multiple");
  const yesNo = Questions.requireDecision(valid);
  assert.deepEqual([yesNo.mode, yesNo.modeDeclared], ["single", false]);
});

test("a stored question from before the answer mode still renders, letting him tick several", () => {
  const result = Questions.latest({ direction: "human", thread: [{ from: "agent", kind: "question", text: three("") }] });
  assert.deepEqual([result.error, result.mode, result.modeDeclared, result.options.length], [undefined, "multiple", false, 3]);
});

test("the stored answer names the ticked letters first, then his whole text verbatim", () => {
  const options = Questions.requireDecision(three("Plusieurs réponses possibles.\n")).options;
  // u2087's reply was cut at 300 characters by the reader; the answer itself keeps every word.
  const long = "Je préfère la lumière actuelle, mais les ombres sont trop dures.\n" + "Des fois, je peux même te proposer des solutions plus claires. ".repeat(12);
  assert.equal(Questions.composeAnswer([options[1], options[2]], long), `Choix : B, C\n\n${long}`);
  assert.equal(Questions.composeAnswer([options[1], options[2]], ""), "Choix : B, C");
  assert.equal(Questions.composeAnswer([], "Aucune, refais la brume."), "Aucune, refais la brume.");
  assert.equal(Questions.composeAnswer(["OUI"], "  "), "Choix : OUI");
});
