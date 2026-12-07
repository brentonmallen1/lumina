import { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft, ListTodo, RefreshCw, Loader, AlertTriangle,
  Inbox, ChevronDown, ChevronRight, RotateCcw, ExternalLink,
  Download, Upload, X,
} from 'lucide-react';
import { useJobs } from '../context/JobContext';
import EnhancementPanel, { DEFAULT_ENHANCEMENT } from '../components/EnhancementPanel';
import type {
  AudioModelMap, EnhancementOptions, PersistentJob, PersistentJobStatus, PersistentJobType,
} from '../types';
import * as api from '../api/client';
import './Jobs.css';

const STATUS_LABELS: Record<PersistentJobStatus, string> = {
  pending: 'Pending',
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  error: 'Error',
  cancelled: 'Cancelled',
};

const TYPE_LABELS: Record<PersistentJobType, string> = {
  transcribe: 'Transcribe',
  enhance: 'Enhance',
  extract: 'Extract',
  summarize: 'Summarize',
  download: 'Download',
  feed_episode: 'Podcast episode',
};

const TYPE_ICONS: Record<PersistentJobType, string> = {
  transcribe: '🎙️',
  enhance: '✨',
  extract: '📄',
  summarize: '📝',
  download: '📥',
  feed_episode: '🎧',
};

type SubmitMode = 'urls' | 'files';

const URL_JOB_TYPES = [
  { value: 'summarize', label: 'Summarize' },
  { value: 'extract',   label: 'Extract text only' },
  { value: 'download',  label: 'Download (YouTube)' },
];

const FILE_JOB_TYPES = [
  { value: 'summarize',  label: 'Summarize',       accept: 'audio, video, PDF or text' },
  { value: 'extract',    label: 'Extract text only', accept: 'audio, video or PDF' },
  { value: 'transcribe', label: 'Transcribe',      accept: 'audio' },
  { value: 'enhance',    label: 'Enhance audio',   accept: 'audio' },
];

const AUDIO_EXT = ['.mp3', '.wav', '.m4a', '.flac', '.ogg', '.webm', '.opus', '.aac', '.wma'];
const VIDEO_EXT = ['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.m4v', '.webm'];
const FILE_ACCEPT: Record<string, string[]> = {
  summarize:  [...AUDIO_EXT, ...VIDEO_EXT, '.pdf', '.txt', '.md', '.markdown'],
  extract:    [...AUDIO_EXT, ...VIDEO_EXT, '.pdf'],
  transcribe: AUDIO_EXT,
  enhance:    AUDIO_EXT,
};

const extOf = (name: string) => {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
};

const formatSize = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

export default function Jobs() {
  const { jobs, activeCounts, refreshJobs, cancelJob, retryJob, isLoading, error } = useJobs();
  const [searchParams, setSearchParams] = useSearchParams();
  const [expandedJob, setExpandedJob] = useState<string | null>(null);
  const [filter, setFilter] = useState<{
    status: string | null;
    type: string | null;
  }>({ status: null, type: null });
  const [batchInput, setBatchInput] = useState('');
  const [batchJobType, setBatchJobType] = useState<string>('summarize');
  const [batchLoading, setBatchLoading] = useState(false);
  const [submitMode, setSubmitMode] = useState<SubmitMode>('urls');
  const [files, setFiles] = useState<File[]>([]);
  const [fileJobType, setFileJobType] = useState<string>('summarize');
  const [enhancement, setEnhancement] = useState<EnhancementOptions>(DEFAULT_ENHANCEMENT);
  const [audioModels, setAudioModels] = useState<AudioModelMap | undefined>();
  const [dragOver, setDragOver] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const selectedJobId = searchParams.get('id');

  useEffect(() => {
    refreshJobs();
  }, [refreshJobs]);

  useEffect(() => {
    if (submitMode === 'files' && !audioModels) {
      api.getAudioModels().then(setAudioModels).catch(() => {});
    }
  }, [submitMode, audioModels]);

  useEffect(() => {
    if (selectedJobId) {
      setExpandedJob(selectedJobId);
    }
  }, [selectedJobId]);

  const filteredJobs = jobs.filter(job => {
    if (filter.status && job.status !== filter.status) return false;
    if (filter.type && job.type !== filter.type) return false;
    return true;
  });

  const handleJobClick = useCallback((job: PersistentJob) => {
    if (expandedJob === job.id) {
      setExpandedJob(null);
      setSearchParams({});
    } else {
      setExpandedJob(job.id);
      setSearchParams({ id: job.id });
    }
  }, [expandedJob, setSearchParams]);

  const handleCancel = useCallback(async (e: React.MouseEvent, jobId: string) => {
    e.stopPropagation();
    await cancelJob(jobId);
  }, [cancelJob]);

  const handleRetry = useCallback(async (e: React.MouseEvent, jobId: string) => {
    e.stopPropagation();
    await retryJob(jobId);
  }, [retryJob]);

  const handleBatchSubmit = useCallback(async () => {
    const urls = batchInput
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0 && (line.startsWith('http://') || line.startsWith('https://')));

    if (urls.length === 0) return;

    setBatchLoading(true);
    setSubmitError(null);
    try {
      await api.createBatchJobs({ urls, job_type: batchJobType });
      setBatchInput('');
      await refreshJobs();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Could not submit jobs');
    } finally {
      setBatchLoading(false);
    }
  }, [batchInput, batchJobType, refreshJobs]);

  const accepted = FILE_ACCEPT[fileJobType] ?? [];
  const unsupported = files.filter(f => !accepted.includes(extOf(f.name)));
  const needsEnhancement = fileJobType === 'enhance' && !Object.values(enhancement).some(Boolean);
  const showEnhancement = fileJobType === 'enhance' || fileJobType === 'transcribe';

  const addFiles = useCallback((list: FileList | null) => {
    if (!list?.length) return;
    // Copy now: the FileList is live and empties when the input is reset,
    // which happens before React runs the updater below.
    const added = Array.from(list);
    setSubmitError(null);
    setFiles(prev => {
      const seen = new Set(prev.map(f => `${f.name}:${f.size}`));
      return [...prev, ...added.filter(f => !seen.has(`${f.name}:${f.size}`))];
    });
  }, []);

  const handleFilesSubmit = useCallback(async () => {
    if (files.length === 0 || unsupported.length > 0 || needsEnhancement) return;
    setBatchLoading(true);
    setSubmitError(null);
    try {
      const config = showEnhancement ? { enhancement } : {};
      await api.createUploadJobs(files, fileJobType, config);
      setFiles([]);
      await refreshJobs();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setBatchLoading(false);
    }
  }, [files, unsupported.length, needsEnhancement, showEnhancement, enhancement, fileJobType, refreshJobs]);

  const formatTime = (iso: string) => {
    const date = new Date(iso);
    const now = new Date();
    const diff = now.getTime() - date.getTime();

    if (diff < 60000) return 'Just now';
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
    return date.toLocaleDateString();
  };

  return (
    <div className="jobs-page">
      <div className="jobs-inner">
        <Link to="/" className="jobs-back">
          <ArrowLeft size={15} aria-hidden="true" />
          All tools
        </Link>

        <header className="jobs-header">
          <div className="jobs-header-icon">
            <ListTodo size={20} aria-hidden="true" />
          </div>
          <div className="jobs-header-content">
            <h1 className="jobs-title">Jobs</h1>
            <p className="jobs-subtitle">Track and manage processing tasks</p>
            {(activeCounts.running > 0 || activeCounts.queued > 0) && (
              <div className="jobs-counts">
                {activeCounts.running > 0 && (
                  <span className="jobs-count-badge running">{activeCounts.running} running</span>
                )}
                {activeCounts.queued > 0 && (
                  <span className="jobs-count-badge queued">{activeCounts.queued} queued</span>
                )}
              </div>
            )}
          </div>
        </header>

        <div className="jobs-filters">
          <select
            className="jobs-filter-select"
            value={filter.status || ''}
            onChange={e => setFilter(f => ({ ...f, status: e.target.value || null }))}
          >
            <option value="">All statuses</option>
            {Object.entries(STATUS_LABELS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
          <select
            className="jobs-filter-select"
            value={filter.type || ''}
            onChange={e => setFilter(f => ({ ...f, type: e.target.value || null }))}
          >
            <option value="">All types</option>
            {Object.entries(TYPE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
          <button className="jobs-refresh-btn" onClick={() => refreshJobs()} disabled={isLoading}>
            <RefreshCw size={14} aria-hidden="true" />
            {isLoading ? 'Loading...' : 'Refresh'}
          </button>
        </div>

        <div className="jobs-batch">
          <div className="jobs-batch-header">
            <Inbox size={16} aria-hidden="true" />
            New jobs
            <div className="jobs-mode-toggle" role="tablist" aria-label="Submit from">
              <button
                type="button"
                role="tab"
                aria-selected={submitMode === 'urls'}
                className={submitMode === 'urls' ? 'active' : ''}
                onClick={() => { setSubmitMode('urls'); setSubmitError(null); }}
              >
                URLs
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={submitMode === 'files'}
                className={submitMode === 'files' ? 'active' : ''}
                onClick={() => { setSubmitMode('files'); setSubmitError(null); }}
              >
                Files
              </button>
            </div>
          </div>

          {submitMode === 'urls' ? (
            <textarea
              className="jobs-batch-textarea"
              placeholder="Paste URLs here (one per line)..."
              value={batchInput}
              onChange={e => setBatchInput(e.target.value)}
              rows={3}
            />
          ) : (
            <>
              <div
                className={`jobs-dropzone${dragOver ? ' drag-over' : ''}`}
                role="button"
                tabIndex={0}
                onClick={() => fileInputRef.current?.click()}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={e => { e.preventDefault(); setDragOver(true); }}
                onDragLeave={() => setDragOver(false)}
                onDrop={e => { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files); }}
              >
                <Upload size={18} aria-hidden="true" />
                <span>
                  Drop files here or <span className="jobs-dropzone-link">browse</span>
                </span>
                <span className="jobs-dropzone-hint">
                  {FILE_JOB_TYPES.find(t => t.value === fileJobType)?.accept} · one job per file
                </span>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                accept={accepted.join(',')}
                onChange={e => { addFiles(e.target.files); e.target.value = ''; }}
              />

              {files.length > 0 && (
                <ul className="jobs-file-list">
                  {files.map((f, i) => {
                    const bad = !accepted.includes(extOf(f.name));
                    return (
                      <li key={`${f.name}:${f.size}`} className={bad ? 'unsupported' : ''}>
                        <span className="jobs-file-name" title={f.name}>{f.name}</span>
                        <span className="jobs-file-size">
                          {bad ? 'Not supported for this job type' : formatSize(f.size)}
                        </span>
                        <button
                          type="button"
                          className="jobs-file-remove"
                          aria-label={`Remove ${f.name}`}
                          onClick={() => setFiles(prev => prev.filter((_, j) => j !== i))}
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              {showEnhancement && (
                <div className="jobs-enhancement">
                  <EnhancementPanel
                    value={enhancement}
                    onChange={setEnhancement}
                    models={audioModels}
                    disabled={batchLoading}
                  />
                </div>
              )}
            </>
          )}

          {submitError && (
            <div className="jobs-submit-error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              {submitError}
            </div>
          )}

          <div className="jobs-batch-actions">
            <div className="jobs-batch-type">
              <label htmlFor="batch-job-type">Job type:</label>
              {submitMode === 'urls' ? (
                <select
                  id="batch-job-type"
                  className="jobs-filter-select"
                  value={batchJobType}
                  onChange={e => setBatchJobType(e.target.value)}
                >
                  {URL_JOB_TYPES.map(t => (
                    <option key={t.value} value={t.value}>{t.label}</option>
                  ))}
                </select>
              ) : (
                <select
                  id="batch-job-type"
                  className="jobs-filter-select"
                  value={fileJobType}
                  onChange={e => setFileJobType(e.target.value)}
                >
                  {FILE_JOB_TYPES.map(t => (
                    <option key={t.value} value={t.value}>{t.label}</option>
                  ))}
                </select>
              )}
            </div>
            {submitMode === 'urls' ? (
              <button
                className="jobs-batch-submit"
                onClick={handleBatchSubmit}
                disabled={batchLoading || !batchInput.trim()}
              >
                {batchLoading ? (
                  <>
                    <Loader size={14} className="job-status-spinner" aria-hidden="true" />
                    Submitting...
                  </>
                ) : (
                  'Submit Batch'
                )}
              </button>
            ) : (
              <button
                className="jobs-batch-submit"
                onClick={handleFilesSubmit}
                disabled={batchLoading || files.length === 0 || unsupported.length > 0 || needsEnhancement}
                title={needsEnhancement ? 'Pick at least one enhancement option' : undefined}
              >
                {batchLoading ? (
                  <>
                    <Loader size={14} className="job-status-spinner" aria-hidden="true" />
                    Uploading...
                  </>
                ) : files.length > 1 ? (
                  `Submit ${files.length} files`
                ) : (
                  'Submit'
                )}
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="jobs-error">
            <AlertTriangle size={16} aria-hidden="true" />
            {error}
          </div>
        )}

        <div className="jobs-list">
          {filteredJobs.length === 0 ? (
            <div className="jobs-empty">
              <Inbox size={40} className="jobs-empty-icon" aria-hidden="true" />
              <p>No jobs found</p>
            </div>
          ) : (
            filteredJobs.map(job => (
              <JobCard
                key={job.id}
                job={job}
                expanded={expandedJob === job.id}
                onClick={() => handleJobClick(job)}
                onCancel={e => handleCancel(e, job.id)}
                onRetry={e => handleRetry(e, job.id)}
                formatTime={formatTime}
              />
            ))
          )}
        </div>
      </div>
    </div>
  );
}

interface JobCardProps {
  job: PersistentJob;
  expanded: boolean;
  onClick: () => void;
  onCancel: (e: React.MouseEvent) => void;
  onRetry: (e: React.MouseEvent) => void;
  formatTime: (iso: string) => string;
}

function JobCard({ job, expanded, onClick, onCancel, onRetry, formatTime }: JobCardProps) {
  const isActive = ['pending', 'queued', 'running'].includes(job.status);
  const canCancel = isActive;
  const canRetry = job.status === 'error' || job.status === 'cancelled';
  const canOpen = job.status === 'done' && (job.type === 'summarize' || job.type === 'extract');
  const canDownload = job.status === 'done' && !!job.output_file;
  const typeIcon = TYPE_ICONS[job.type] || '📋';

  return (
    <div className="job-card">
      <div className="job-card-header" onClick={onClick}>
        {job.thumbnail ? (
          <img
            className="job-thumbnail"
            src={`data:image/webp;base64,${job.thumbnail}`}
            alt=""
          />
        ) : (
          <div className="job-thumbnail-placeholder">{typeIcon}</div>
        )}
        <div className="job-info">
          <h3 className="job-title">
            {job.source_title || job.source_ref || job.input_file || `Job ${job.id.slice(0, 8)}`}
          </h3>
          <div className="job-meta">
            <span className={`job-status ${job.status}`}>
              {job.status === 'running' && (
                <Loader size={12} className="job-status-spinner" aria-hidden="true" />
              )}
              {STATUS_LABELS[job.status]}
            </span>
            <span className="job-meta-separator">·</span>
            <span>{TYPE_LABELS[job.type]}</span>
            <span className="job-meta-separator">·</span>
            <span>{formatTime(job.created_at)}</span>
            {job.status_detail && isActive && (
              <>
                <span className="job-meta-separator">·</span>
                <span>{job.status_detail}</span>
              </>
            )}
          </div>
        </div>
        <div className="job-actions">
          {canOpen && (
            <Link
              to={`/summarize?jobId=${job.id}`}
              className="job-open-btn"
              onClick={(e) => e.stopPropagation()}
            >
              <ExternalLink size={14} aria-hidden="true" />
              Open
            </Link>
          )}
          {canDownload && (
            <a
              href={api.getJobOutputUrl(job.id)}
              className="job-open-btn"
              onClick={(e) => e.stopPropagation()}
              download
            >
              <Download size={14} aria-hidden="true" />
              Download
            </a>
          )}
          {canRetry && (
            <button className="job-retry-btn" onClick={onRetry}>
              <RotateCcw size={14} aria-hidden="true" />
              Retry
            </button>
          )}
          {canCancel && (
            <button className="job-cancel-btn" onClick={onCancel}>
              Cancel
            </button>
          )}
          {expanded ? (
            <ChevronDown size={18} aria-hidden="true" />
          ) : (
            <ChevronRight size={18} aria-hidden="true" />
          )}
        </div>
      </div>

      {expanded && (
        <div className="job-expanded">
          {job.error && (
            <div className="job-error-msg">
              <AlertTriangle size={16} aria-hidden="true" />
              <span>{job.error}</span>
            </div>
          )}
          {job.result && (
            <>
              <div className="job-detail-label">Result</div>
              <div className="job-result">
                {job.result}
                {job.result_truncated && '…'}
              </div>
              {job.result_truncated && (
                <p className="job-pending-msg">Preview only — open the job to see the full result.</p>
              )}
            </>
          )}
          {!job.error && !job.result && (
            <p className="job-pending-msg">
              {job.status === 'running' ? 'Processing...' : 'No result yet'}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
