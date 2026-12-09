import { contribute, defineFacet } from "@p2/app/v1";
import { Extensions } from "@p2/app/v1/worker";
import { pdfExtension } from "./tool.ts";

/** The `pdf` tool: reads PDFs with the machine's poppler tools, in the session's own environment. */
export default defineFacet((host) => {
	contribute(host, "p2.pdf-tools", (self) => {
		self.contribute(Extensions, { [pdfExtension.name]: pdfExtension });
	});
});
