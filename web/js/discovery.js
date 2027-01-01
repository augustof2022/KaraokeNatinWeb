/* On-device suggestions. Only return metadata and search terms. Never query
 * mirrors, open players or send the listener's history to the room. */
(function (global) {
  "use strict";
  var KN = global.KN = global.KN || {};

  function labels(video) {
    var title = String(video.title || "").replace(/\s*[(\[].*$/, "").replace(/\s*\b(karaoke|videoke|minus one|instrumental)\b.*$/i,"").trim();
    var artist = title.match(/\s+by\s+(.+)$/i);
    var parts = title.split(/\s+[-–—|]\s+/);
    // Uploads put artists on either side. Keep both terms for matching and
    // only label an artist explicitly when a title actually says "by".
    var terms = artist ? [artist[1]] : parts.length === 2 ? parts : [];
    var genres = title.match(/\b(opm|rock|pop|ballads?|country|r&b|soul|jazz|disco|reggae|duet|80s|90s)\b/ig) || [];
    return terms.concat(genres).map(function (t) { return t.trim(); }).filter(function (t) {
      return t.length > 1 && t.length <= 40 && !/^(lyrics|hd|official|version|with lyrics)$/i.test(t);
    });
  }

  function rank(queue, history, favorites, pool) {
    var terms = Object.create(null), channels = Object.create(null), used = new Set();
    function weigh(video, weight) {
      if (video.author) channels[video.author] = (channels[video.author] || 0) + weight;
      labels(video).forEach(function (t) {
        var key = t.toLowerCase();
        if (!terms[key]) terms[key] = {text:t, weight:0};
        terms[key].weight += weight;
      });
    }
    queue.forEach(function (v) { used.add(v.id); weigh(v,5); });
    history.forEach(function (v) { weigh(v,3); });
    favorites.forEach(function (v) { weigh(v,1); });
    var songs = [];
    function consider(v, score) {
      if (!v.id || used.has(v.id) || KN.embed.cached(v.id) === KN.embed.NO) return;
      used.add(v.id);
      labels(v).forEach(function (t) {
        var term = terms[t.toLowerCase()];
        if (term) score += term.weight;
      });
      if (v.author && channels[v.author]) score += channels[v.author];
      if (score) songs.push({video:v,score:score});
    }
    history.slice(0,30).forEach(function (v) { consider(v,3); });
    favorites.forEach(function (v) { consider(v,2); });
    pool.forEach(function (v) { consider(v,0); });
    return {
      songs:songs.sort(function (a,b) { return b.score-a.score; }).slice(0,6).map(function (item) { return item.video; }),
      topics:Object.keys(terms).sort(function (a,b) { return terms[b].weight-terms[a].weight; }).slice(0,4).map(function (key) { return terms[key].text; }),
      channels:Object.keys(channels).sort(function (a,b) { return channels[b]-channels[a]; }).slice(0,3)
    };
  }
  KN.discovery = {rank:rank};
})(typeof window !== "undefined" ? window : globalThis);
