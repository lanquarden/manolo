import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { appView, ForumIcon, useMe } from "@earendil-works/pi-roam/v1/web";
import { reports } from "./contract.ts";
import { Usage } from "./usage-web.tsx";

const labels = reports.messages({ en: { app: "Usage" } });
function Report() {
	const me = useMe();
	if (me?.kind !== "person" || !me.owner) return null;
	return <main style={{ height: "100%", overflow: "auto", padding: 16 }}><Usage /></main>;
}
export default defineFacet((_host, self) => {
	self.contribute(Translations, labels.translations);
	appView(self, { id: reports.app("report"), listed: false, title: labels.message("app"), component: Report, icon: ForumIcon });
});
