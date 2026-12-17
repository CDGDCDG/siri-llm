const DELTA_EVENT = "session.response.choices[].items[].message.content[].text.value.delta";
const VALUE_DONE_EVENT = "session.response.choices[].items[].message.content[].text.value.done";
const CITATION_EVENT = "session.response.choices[].items[].message.content[].text.annotations[].added";
const IMAGE_ADDED_EVENT = "session.response.choices[].items[].image_generator_call.images[].added";

/**
 * Extracts text, Writing Tools refinements, web search citations, generated image info,
 * and session ID from `src/siri.mjs` SSE output.
 * @param {string} sseBody Raw SSE response body produced by `src/main.mjs`
 * @param {{mode?: "chat" | "compose"}} [options]
 * @returns {{sessionId: string, text: string, refinements: string[], citations: {title: string, url: string}[], imageUrl: string, imageFilename: string}}
 */
export function extractSiriOutcome(sseBody, { mode = "chat" } = {}) {
	const events = [];
	for (const match of String(sseBody ?? "").matchAll(/^data: (.*)$/gm)) {
		try {
			events.push(JSON.parse(match[1]));
		} catch {
			// Skip malformed frames safely.
		}
	}

	let sessionId = "";
	for (const ev of events) {
		if (ev?.["session.created"]?.id) {
			sessionId = ev["session.created"].id;
			break;
		}
		if (ev?.["session.response.created"]?.session_id) {
			sessionId = ev["session.response.created"].session_id;
			break;
		}
		if (ev?.["session.response.done"]?.session_id) {
			sessionId = ev["session.response.done"].session_id;
			break;
		}
	}

	const deltas = events
		.filter(ev => DELTA_EVENT in ev)
		.map(ev => ev[DELTA_EVENT]?.delta ?? "")
		.join("");

	let rawJson = deltas;
	if (!rawJson) {
		const doneEv = events.find(ev => VALUE_DONE_EVENT in ev);
		rawJson = doneEv?.[VALUE_DONE_EVENT]?.value ?? "";
	}

	let text = "";
	let refinements = [];
	if (rawJson) {
		try {
			const parsed = JSON.parse(rawJson);
			if (mode === "compose") {
				text = typeof parsed?.body === "string" ? parsed.body : (typeof parsed?.content === "string" ? parsed.content : "");
				refinements = Array.isArray(parsed?.refinements) ? parsed.refinements.filter(item => typeof item === "string") : [];
			} else {
				text = typeof parsed?.content === "string" ? parsed.content : (typeof parsed?.body === "string" ? parsed.body : "");
			}
		} catch {
			text = rawJson;
		}
	}

	const citations = events
		.filter(ev => CITATION_EVENT in ev)
		.map(ev => ev[CITATION_EVENT]?.annotation?.url_citation)
		.filter(item => item && typeof item.url === "string")
		.map(item => ({ title: typeof item.title === "string" ? item.title : "", url: item.url }));

	const imageEvent = events.find(ev => IMAGE_ADDED_EVENT in ev);
	const imageUrl = String(imageEvent?.[IMAGE_ADDED_EVENT]?.image?.url ?? "");
	const imageFilename = /\/([0-9a-f]+\.(?:png|jpg|webp))(?:\?.*)?$/i.exec(imageUrl)?.[1] ?? "";

	return { sessionId, text, refinements, citations, imageUrl, imageFilename };
}
