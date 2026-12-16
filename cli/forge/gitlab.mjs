// GitLab (gitlab.com or self-hosted: set `api` to https://host/api/v4).
//   GET  /projects/:id/merge_requests/:iid
//   POST /projects/:id/uploads                    multipart field "file" -> {url: "/uploads/<secret>/<name>", ...}
//   POST /projects/:id/merge_requests/:iid/notes  {body}
//   PUT  /projects/:id/merge_requests/:iid        {description}
// `:id` is the numeric project id or URL-encoded full path (nested groups work). Uploaded URLs are project-relative
// (`/uploads/...`) and expanded by GitLab's Markdown renderer in descriptions and comments of that project.
import fs from 'node:fs';
import { authHeaders, createClient } from './http.mjs';

const MIME_TYPES = {
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
};

export function create(forge, { dryRun }) {
  const api = createClient({
    base: forge.api ?? 'https://gitlab.com/api/v4',
    headers: { Accept: 'application/json' },
    auth: () => authHeaders(forge, 'Bearer'),
    dryRun,
  });

  const project = repo => encodeURIComponent(repo);

  return {
    // GitLab Flavored Markdown turns ![alt](url) into an inline HTML5 player for video (.mp4) and audio (.wav) too
    embedMedia: true,

    // repo: owner/name, group/subgroup/name, or numeric project id
    async resolve({ repo, number }) {
      if (!/^(\d+|[^/\s]+(?:\/[^/\s]+)+)$/.test(repo ?? '') || !number) {
        throw new Error('needs --repo <group/name|id> and --pr <number>');
      }
      const mr = await api.get(`/projects/${project(repo)}/merge_requests/${Number(number)}`);
      return {
        id: mr.id, number: mr.iid, repo, projectId: mr.project_id,
        title: mr.title, url: mr.web_url, description: mr.description ?? '',
      };
    },

    async uploadImage(pr, file, name) {
      const form = new FormData();
      const dot = name.lastIndexOf('.');
      const type = (dot >= 0 && MIME_TYPES[name.slice(dot).toLowerCase()]) || 'application/octet-stream';
      form.append('file', new Blob([fs.readFileSync(file)], { type }), name);
      const answer = await api.write('POST', `/projects/${project(pr.repo)}/uploads`, { body: form, note: file });
      if (answer === null) return { markdownUrl: `/uploads/<secret>/${encodeURIComponent(name)}` };
      if (typeof answer.url !== 'string' || !answer.url.startsWith('/')) {
        throw new Error(`unexpected upload answer for ${file}: ${JSON.stringify(answer).slice(0, 200)}`);
      }
      return { markdownUrl: answer.url };
    },

    async comment(pr, markdown) {
      const answer = await api.write('POST', `/projects/${project(pr.repo)}/merge_requests/${pr.number}/notes`, {
        json: { body: markdown },
      });
      return {
        url: answer?.id && pr.url ? `${pr.url}#note_${answer.id}` : pr.url,
        id: answer?.id ?? null,
      };
    },

    async getDescription(pr) {
      return pr.description;
    },

    async setDescription(pr, markdown) {
      const answer = await api.write('PUT', `/projects/${project(pr.repo)}/merge_requests/${pr.number}`, {
        json: { description: markdown },
      });
      return { url: answer?.web_url ?? pr.url };
    },
  };
}
