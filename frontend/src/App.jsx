import { useCallback, useEffect, useState } from 'react'
import api, { TOKEN_STORAGE_KEY } from './services/api'

function formatSize(bytes) {
  if (bytes == null) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function SharedLinkView({ token }) {
  const [info, setInfo] = useState(null)
  const [password, setPassword] = useState('')
  const [needsPassword, setNeedsPassword] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const loadShareInfo = useCallback(async (pwd = '') => {
    try {
      setLoading(true)
      setError('')
      const res = await api.get(`/shares/${token}`, {
        headers: pwd ? { 'x-share-password': pwd } : {}
      })
      setInfo(res.data)
      setNeedsPassword(false)
    } catch (err) {
      if (err.response?.status === 401) {
        setNeedsPassword(true)
        setError(err.response?.data?.error || 'Password required')
      } else {
        setError(err.response?.data?.error || 'Unable to load shared file')
      }
    } finally {
      setLoading(false)
    }
  }, [token])

  useEffect(() => {
    let active = true
    ;(async () => {
      try {
        const res = await api.get(`/shares/${token}`)
        if (!active) return
        setInfo(res.data)
        setNeedsPassword(false)
      } catch (err) {
        if (!active) return
        if (err.response?.status === 401) {
          setNeedsPassword(true)
          setError(err.response?.data?.error || 'Password required')
        } else {
          setError(err.response?.data?.error || 'Unable to load shared file')
        }
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [token])

  const handleDownloadShared = async () => {
    try {
      setError('')
      const res = await api.post(
        `/shares/${token}/download`,
        password ? { password } : {},
        { responseType: 'blob' }
      )
      const url = window.URL.createObjectURL(res.data)
      const link = document.createElement('a')
      link.href = url
      link.download = info?.file?.original_name || 'shared-file'
      link.click()
      window.URL.revokeObjectURL(url)
      await loadShareInfo(password)
    } catch (err) {
      let msg = 'Download failed.'
      if (err.response?.data instanceof Blob) {
        try {
          const parsed = JSON.parse(await err.response.data.text())
          if (parsed.error) msg = parsed.error
        } catch {
          // keep default
        }
      } else if (err.response?.data?.error) {
        msg = err.response.data.error
      }
      setError(msg)
    }
  }

  return (
    <div className="min-h-screen bg-gray-100 flex items-center justify-center p-6">
      <div className="bg-white rounded-xl shadow-sm p-8 w-full max-w-lg">
        <h1 className="text-2xl font-bold text-gray-800 mb-2">Shared File</h1>
        {error && (
          <div className="bg-red-100 text-red-700 p-3 rounded-lg mb-4 text-sm">
            {error}
          </div>
        )}
        {loading ? (
          <p className="text-gray-500">Checking sharing link...</p>
        ) : needsPassword ? (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              loadShareInfo(password)
            }}
            className="space-y-3"
          >
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter share password"
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
            />
            <button
              type="submit"
              className="w-full bg-blue-600 hover:bg-blue-700 text-white py-2.5 rounded-lg font-medium"
            >
              Unlock Shared File
            </button>
          </form>
        ) : info ? (
          <div className="space-y-4">
            <div className="border rounded-lg p-4 bg-gray-50">
              <p className="font-semibold text-gray-800">{info.file.original_name}</p>
              <p className="text-sm text-gray-500 mt-1">
                Size: {formatSize(info.file.size)} · Permission: {info.permission}
              </p>
              {info.expires_at && (
                <p className="text-xs text-gray-500 mt-1">
                  Expires: {new Date(info.expires_at).toLocaleString()}
                </p>
              )}
            </div>

            {info.permission === 'download' ? (
              <button
                type="button"
                onClick={handleDownloadShared}
                className="w-full bg-blue-600 hover:bg-blue-700 text-white py-2.5 rounded-lg font-medium"
              >
                Download File
              </button>
            ) : (
              <p className="text-sm text-gray-600">
                This link grants view-only access (downloads disabled).
              </p>
            )}
          </div>
        ) : null}

        <div className="mt-6 text-center">
          <a href="/" className="text-sm text-blue-600 hover:underline">
            Back to Storage MVP
          </a>
        </div>
      </div>
    </div>
  )
}

function App() {
  const shareToken = new URLSearchParams(window.location.search).get('share')

  const [user, setUser] = useState(null)
  const [authMode, setAuthMode] = useState('login')
  const [authForm, setAuthForm] = useState({ name: '', email: '', password: '' })
  const [authLoading, setAuthLoading] = useState(() =>
    Boolean(localStorage.getItem(TOKEN_STORAGE_KEY))
  )

  const [files, setFiles] = useState([])
  const [storageType, setStorageType] = useState('offline')
  const [uploadVisibility, setUploadVisibility] = useState('private')
  const [loading, setLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [error, setError] = useState('')

  // Sharing modal state
  const [shareFile, setShareFile] = useState(null)
  const [shares, setShares] = useState([])
  const [createdShareUrl, setCreatedShareUrl] = useState('')
  const [shareForm, setShareForm] = useState({
    shareType: 'link',
    sharedWithEmail: '',
    permission: 'download',
    expiresInHours: '24',
    password: '',
    maxDownloads: '',
  })

  // Version history modal state
  const [versionFile, setVersionFile] = useState(null)
  const [versions, setVersions] = useState([])

  const handleLogout = useCallback(() => {
    localStorage.removeItem(TOKEN_STORAGE_KEY)
    setUser(null)
    setFiles([])
    setError('')
  }, [])

  const fetchProfile = useCallback(async () => {
    const token = localStorage.getItem(TOKEN_STORAGE_KEY)
    if (!token) {
      setAuthLoading(false)
      return null
    }
    try {
      const response = await api.get('/auth/me')
      setUser(response.data.user)
      return response.data.user
    } catch {
      localStorage.removeItem(TOKEN_STORAGE_KEY)
      setUser(null)
      return null
    } finally {
      setAuthLoading(false)
    }
  }, [])

  const fetchFiles = useCallback(async () => {
    try {
      setLoading(true)
      const response = await api.get('/files')
      setFiles(response.data)
      setError('')
    } catch (err) {
      if (err.response?.status === 401) {
        handleLogout()
      } else {
        setError(err.response?.data?.error || 'Unable to load files. Check your backend.')
      }
    } finally {
      setLoading(false)
    }
  }, [handleLogout])

  useEffect(() => {
    if (shareToken) return
    const token = localStorage.getItem(TOKEN_STORAGE_KEY)
    if (!token) return

    let active = true
    ;(async () => {
      try {
        const response = await api.get('/auth/me')
        if (!active) return
        setUser(response.data.user)
        const filesRes = await api.get('/files')
        if (active) setFiles(filesRes.data)
      } catch {
        localStorage.removeItem(TOKEN_STORAGE_KEY)
        if (active) setUser(null)
      } finally {
        if (active) setAuthLoading(false)
      }
    })()

    return () => {
      active = false
    }
  }, [shareToken])

  if (shareToken) {
    return <SharedLinkView token={shareToken} />
  }

  const handleAuthSubmit = async (event) => {
    event.preventDefault()
    setError('')
    try {
      const endpoint = authMode === 'register' ? '/auth/register' : '/auth/login'
      const payload =
        authMode === 'register'
          ? authForm
          : { email: authForm.email, password: authForm.password }

      const response = await api.post(endpoint, payload)
      localStorage.setItem(TOKEN_STORAGE_KEY, response.data.token)
      setUser(response.data.user)
      setAuthForm({ name: '', email: '', password: '' })
      await fetchFiles()
    } catch (err) {
      setError(err.response?.data?.error || 'Authentication failed.')
    }
  }

  const handleUpload = async (event) => {
    const selectedFile = event.target.files[0]
    if (!selectedFile) return

    const formData = new FormData()
    formData.append('storage_type', storageType)
    formData.append('visibility', uploadVisibility)
    formData.append('file', selectedFile)

    try {
      setError('')
      setUploading(true)
      setUploadProgress(0)
      await api.post('/files/upload', formData, {
        onUploadProgress: (progressEvent) => {
          if (progressEvent.total) {
            setUploadProgress(
              Math.round((progressEvent.loaded * 100) / progressEvent.total)
            )
          }
        }
      })
      await Promise.all([fetchFiles(), fetchProfile()])
    } catch (err) {
      setError(err.response?.data?.error || 'File upload failed.')
    } finally {
      setUploading(false)
      setUploadProgress(0)
      event.target.value = ''
    }
  }

  const triggerBlobDownload = async (urlPath, filename) => {
    try {
      setError('')
      const response = await api.get(urlPath, { responseType: 'blob' })
      const url = window.URL.createObjectURL(response.data)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
      window.URL.revokeObjectURL(url)
    } catch (err) {
      let message = 'Download failed.'
      if (err.response?.data instanceof Blob) {
        try {
          const parsed = JSON.parse(await err.response.data.text())
          if (parsed.error) message = parsed.error
        } catch {
          // Keep default
        }
      } else if (err.response?.data?.error) {
        message = err.response.data.error
      }
      setError(message)
    }
  }

  const handleDelete = async (id) => {
    if (!window.confirm('Delete this file?')) return
    try {
      setError('')
      await api.delete(`/files/${id}`)
      await Promise.all([fetchFiles(), fetchProfile()])
    } catch (err) {
      setError(err.response?.data?.error || 'File deletion failed.')
    }
  }

  const handleVisibilityChange = async (fileId, visibility) => {
    try {
      setError('')
      await api.patch(`/files/${fileId}/visibility`, { visibility })
      await fetchFiles()
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to update visibility.')
    }
  }

  const openShareModal = async (file) => {
    setShareFile(file)
    setCreatedShareUrl('')
    try {
      const res = await api.get(`/files/${file.id}/shares`)
      setShares(res.data.shares || [])
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to load shares.')
    }
  }

  const handleCreateShare = async (e) => {
    e.preventDefault()
    if (!shareFile) return
    try {
      setError('')
      const res = await api.post(`/files/${shareFile.id}/shares`, {
        shareType: shareForm.shareType,
        sharedWithEmail:
          shareForm.shareType === 'user' ? shareForm.sharedWithEmail : undefined,
        permission: shareForm.permission,
        expiresInHours: shareForm.expiresInHours || undefined,
        password: shareForm.password || undefined,
        maxDownloads: shareForm.maxDownloads || undefined,
      })
      if (res.data.token) {
        setCreatedShareUrl(`${window.location.origin}/?share=${res.data.token}`)
      }
      const listRes = await api.get(`/files/${shareFile.id}/shares`)
      setShares(listRes.data.shares || [])
      await fetchFiles()
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to create share.')
    }
  }

  const handleRevokeShare = async (shareId) => {
    if (!shareFile) return
    try {
      await api.delete(`/files/${shareFile.id}/shares/${shareId}`)
      const listRes = await api.get(`/files/${shareFile.id}/shares`)
      setShares(listRes.data.shares || [])
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to revoke share.')
    }
  }

  const openVersionsModal = async (file) => {
    setVersionFile(file)
    try {
      const res = await api.get(`/files/${file.id}/versions`)
      setVersions(res.data.versions || [])
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to load version history.')
    }
  }

  const handleUploadNewVersion = async (event) => {
    const selectedFile = event.target.files[0]
    if (!selectedFile || !versionFile) return
    const formData = new FormData()
    formData.append('storage_type', storageType)
    formData.append('file', selectedFile)
    try {
      setError('')
      await api.post(`/files/${versionFile.id}/versions`, formData)
      const [verRes] = await Promise.all([
        api.get(`/files/${versionFile.id}/versions`),
        fetchFiles(),
        fetchProfile(),
      ])
      setVersions(verRes.data.versions || [])
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to upload new version.')
    } finally {
      event.target.value = ''
    }
  }

  const handleRestoreVersion = async (versionNumber) => {
    if (!versionFile) return
    try {
      setError('')
      await api.post(`/files/${versionFile.id}/versions/${versionNumber}/restore`)
      const [verRes] = await Promise.all([
        api.get(`/files/${versionFile.id}/versions`),
        fetchFiles(),
        fetchProfile(),
      ])
      setVersions(verRes.data.versions || [])
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to restore version.')
    }
  }

  if (authLoading) {
    return (
      <div className="min-h-screen bg-gray-100 flex items-center justify-center p-6">
        <p className="text-gray-600">Loading workspace...</p>
      </div>
    )
  }

  if (!user) {
    return (
      <div className="min-h-screen bg-gray-100 flex items-center justify-center p-6">
        <div className="bg-white rounded-xl shadow-sm p-8 w-full max-w-md">
          <h1 className="text-2xl font-bold text-gray-800">Storage MVP</h1>
          <p className="text-gray-500 mt-1 mb-6">
            {authMode === 'login'
              ? 'Sign in to access your encrypted files'
              : 'Create an account to upload and manage files'}
          </p>

          {error && (
            <div className="bg-red-100 text-red-700 p-3 rounded-lg mb-4 text-sm">
              {error}
            </div>
          )}

          <form onSubmit={handleAuthSubmit} className="space-y-4">
            {authMode === 'register' && (
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Name
                </label>
                <input
                  type="text"
                  required
                  value={authForm.name}
                  onChange={(e) => setAuthForm({ ...authForm, name: e.target.value })}
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  placeholder="Shubham Gupta"
                />
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Email
              </label>
              <input
                type="email"
                required
                value={authForm.email}
                onChange={(e) => setAuthForm({ ...authForm, email: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                placeholder="you@example.com"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Password
              </label>
              <input
                type="password"
                required
                minLength={8}
                value={authForm.password}
                onChange={(e) => setAuthForm({ ...authForm, password: e.target.value })}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                placeholder="Minimum 8 characters"
              />
            </div>

            <button
              type="submit"
              className="w-full bg-blue-600 hover:bg-blue-700 text-white py-2.5 rounded-lg font-medium"
            >
              {authMode === 'login' ? 'Sign In' : 'Create Account'}
            </button>
          </form>

          <div className="mt-5 text-center text-sm text-gray-600">
            {authMode === 'login' ? (
              <button
                type="button"
                onClick={() => {
                  setError('')
                  setAuthMode('register')
                }}
                className="text-blue-600 hover:underline"
              >
                Need an account? Register
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setError('')
                  setAuthMode('login')
                }}
                className="text-blue-600 hover:underline"
              >
                Already have an account? Sign In
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  const quotaPct = user.storage_quota_bytes
    ? Math.min(100, Math.round((user.used_storage_bytes / user.storage_quota_bytes) * 100))
    : 0

  return (
    <div className="min-h-screen bg-gray-100 p-6 md:p-10">
      <div className="max-w-6xl mx-auto">
        {/* Header */}
        <div className="flex flex-col sm:flex-row justify-between gap-4 mb-6">
          <div>
            <h1 className="text-3xl font-bold text-gray-800">Storage MVP</h1>
            <p className="text-gray-500 mt-1">
              Signed in as <span className="font-medium text-gray-700">{user.name}</span>{' '}
              ({user.email}) · <span className="uppercase text-xs font-semibold">{user.role}</span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {user.role !== 'viewer' && (
              <>
                <select
                  value={uploadVisibility}
                  onChange={(e) => setUploadVisibility(e.target.value)}
                  className="bg-white border border-gray-300 rounded-lg px-3 py-3 text-sm text-gray-700"
                  aria-label="Upload visibility"
                >
                  <option value="private">Private</option>
                  <option value="link-only">Link-only</option>
                  <option value="public">Public</option>
                </select>

                <label className="bg-blue-600 hover:bg-blue-700 text-white px-5 py-3 rounded-lg cursor-pointer text-center">
                  {uploading ? `Uploading (${uploadProgress}%)...` : '+ Upload File'}
                  <input
                    type="file"
                    className="hidden"
                    onChange={handleUpload}
                    disabled={uploading}
                  />
                </label>
              </>
            )}

            <button
              type="button"
              onClick={handleLogout}
              className="bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 px-4 py-3 rounded-lg text-sm font-medium"
            >
              Logout
            </button>
          </div>
        </div>

        {/* Upload progress */}
        {uploading && (
          <div className="bg-white rounded-lg p-3 shadow-sm mb-5">
            <div className="flex justify-between text-xs text-gray-600 mb-1">
              <span>Uploading and encrypting...</span>
              <span>{uploadProgress}%</span>
            </div>
            <div className="w-full bg-gray-200 rounded-full h-2">
              <div
                className="bg-blue-600 h-2 rounded-full transition-all"
                style={{ width: `${uploadProgress}%` }}
              />
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <div className="bg-red-100 text-red-700 p-3 rounded-lg mb-5">
            {error}
          </div>
        )}

        {/* Storage information */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-8">
          <div className="bg-white rounded-xl p-6 shadow-sm">
            <p className="text-gray-500">Total Files</p>
            <h2 className="text-3xl font-bold mt-2">{files.length}</h2>
          </div>

          <div className="bg-white rounded-xl p-6 shadow-sm flex items-center justify-between gap-4">
            <div>
              <p className="text-gray-500">Storage Type</p>
              <h2 className="text-3xl font-bold mt-2 text-blue-600 capitalize">
                {storageType}
              </h2>
            </div>

            <div className="inline-flex rounded-lg bg-gray-100 p-1">
              <button
                type="button"
                onClick={() => setStorageType('offline')}
                className={`px-3 py-1.5 rounded-md text-sm font-medium transition ${
                  storageType === 'offline'
                    ? 'bg-white text-green-700 shadow-sm'
                    : 'text-gray-600 hover:text-gray-800'
                }`}
              >
                Offline
              </button>
              <button
                type="button"
                onClick={() => setStorageType('online')}
                className={`px-3 py-1.5 rounded-md text-sm font-medium transition ${
                  storageType === 'online'
                    ? 'bg-white text-blue-700 shadow-sm'
                    : 'text-gray-600 hover:text-gray-800'
                }`}
              >
                Online
              </button>
            </div>
          </div>

          <div className="bg-white rounded-xl p-6 shadow-sm">
            <p className="text-gray-500">Storage Quota</p>
            <p className="text-sm font-semibold text-gray-800 mt-2">
              {formatSize(user.used_storage_bytes)} / {formatSize(user.storage_quota_bytes)}
            </p>
            <div className="w-full bg-gray-200 rounded-full h-2 mt-3">
              <div
                className="bg-blue-600 h-2 rounded-full"
                style={{ width: `${quotaPct}%` }}
              />
            </div>
          </div>
        </div>

        {/* File list */}
        <div className="bg-white rounded-xl shadow-sm p-6">
          <h2 className="text-xl font-semibold mb-5">My Files</h2>

          {loading ? (
            <p className="text-gray-500">Loading files...</p>
          ) : files.length === 0 ? (
            <p className="text-gray-500">
              No files uploaded yet. Upload your first file!
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b text-gray-500 text-sm">
                    <th className="py-3">File Name</th>
                    <th className="py-3">Size</th>
                    <th className="py-3">Storage</th>
                    <th className="py-3">Visibility</th>
                    <th className="py-3">Version / Security</th>
                    <th className="py-3">Actions</th>
                  </tr>
                </thead>

                <tbody>
                  {files.map((file) => {
                    const isOwnerOrAdmin =
                      user.role === 'admin' || file.user_id === user.id
                    return (
                      <tr key={file.id} className="border-b">
                        <td className="py-4 font-medium">{file.original_name}</td>

                        <td className="py-4 text-gray-500">
                          {formatSize(file.size)}
                        </td>

                        <td className="py-4">
                          <span
                            className={`px-3 py-1 rounded-full text-sm ${
                              file.storage_type === 'online'
                                ? 'bg-blue-100 text-blue-700'
                                : 'bg-green-100 text-green-700'
                            }`}
                          >
                            {file.storage_type}
                          </span>
                        </td>

                        <td className="py-4">
                          {isOwnerOrAdmin ? (
                            <select
                              value={file.visibility || 'private'}
                              onChange={(e) =>
                                handleVisibilityChange(file.id, e.target.value)
                              }
                              className="border border-gray-300 rounded px-2 py-1 text-xs bg-white"
                            >
                              <option value="private">private</option>
                              <option value="link-only">link-only</option>
                              <option value="public">public</option>
                            </select>
                          ) : (
                            <span className="text-xs text-gray-600">
                              {file.visibility}
                            </span>
                          )}
                        </td>

                        <td className="py-4 text-xs text-gray-600">
                          v{file.current_version || 1} ·{' '}
                          {file.encryption_status === 'encrypted' ? 'AES-GCM' : 'Plain'}
                          {file.compression_status === 'compressed' ? ' · gzip' : ''}
                        </td>

                        <td className="py-4">
                          <div className="flex flex-wrap gap-3 text-sm">
                            <button
                              onClick={() =>
                                triggerBlobDownload(
                                  `/files/${file.id}/download`,
                                  file.original_name
                                )
                              }
                              className="text-blue-600 hover:underline"
                            >
                              Download
                            </button>

                            <button
                              onClick={() => openVersionsModal(file)}
                              className="text-gray-700 hover:underline"
                            >
                              Versions
                            </button>

                            {isOwnerOrAdmin && (
                              <>
                                <button
                                  onClick={() => openShareModal(file)}
                                  className="text-indigo-600 hover:underline"
                                >
                                  Share
                                </button>
                                <button
                                  onClick={() => handleDelete(file.id)}
                                  className="text-red-600 hover:underline"
                                >
                                  Delete
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Share Modal */}
        {shareFile && (
          <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-xl p-6 max-w-lg w-full shadow-lg">
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-lg font-semibold">
                  Share: {shareFile.original_name}
                </h3>
                <button
                  type="button"
                  onClick={() => setShareFile(null)}
                  className="text-gray-500 hover:text-gray-800"
                >
                  Close
                </button>
              </div>

              <form onSubmit={handleCreateShare} className="space-y-3 mb-5">
                <div className="grid grid-cols-2 gap-3">
                  <select
                    value={shareForm.shareType}
                    onChange={(e) =>
                      setShareForm({ ...shareForm, shareType: e.target.value })
                    }
                    className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  >
                    <option value="link">Sharing Link</option>
                    <option value="user">Registered User</option>
                  </select>

                  <select
                    value={shareForm.permission}
                    onChange={(e) =>
                      setShareForm({ ...shareForm, permission: e.target.value })
                    }
                    className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  >
                    <option value="download">View & Download</option>
                    <option value="view">View Only</option>
                  </select>
                </div>

                {shareForm.shareType === 'user' && (
                  <input
                    type="email"
                    required
                    value={shareForm.sharedWithEmail}
                    onChange={(e) =>
                      setShareForm({ ...shareForm, sharedWithEmail: e.target.value })
                    }
                    placeholder="Recipient user email"
                    className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                )}

                <div className="grid grid-cols-3 gap-2">
                  <input
                    type="number"
                    min="1"
                    value={shareForm.expiresInHours}
                    onChange={(e) =>
                      setShareForm({ ...shareForm, expiresInHours: e.target.value })
                    }
                    placeholder="Expiry (hrs)"
                    className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                  <input
                    type="number"
                    min="1"
                    value={shareForm.maxDownloads}
                    onChange={(e) =>
                      setShareForm({ ...shareForm, maxDownloads: e.target.value })
                    }
                    placeholder="Max downloads"
                    className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                  <input
                    type="password"
                    value={shareForm.password}
                    onChange={(e) =>
                      setShareForm({ ...shareForm, password: e.target.value })
                    }
                    placeholder="Password (opt)"
                    className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                </div>

                <button
                  type="submit"
                  className="w-full bg-blue-600 hover:bg-blue-700 text-white py-2 rounded-lg text-sm font-medium"
                >
                  Create Share
                </button>
              </form>

              {createdShareUrl && (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 mb-4 text-xs break-all">
                  <p className="font-semibold text-blue-800 mb-1">
                    Share Link (copy now, shown once):
                  </p>
                  <p className="text-blue-900">{createdShareUrl}</p>
                </div>
              )}

              <h4 className="text-sm font-semibold text-gray-700 mb-2">
                Active Shares
              </h4>
              {shares.length === 0 ? (
                <p className="text-xs text-gray-500">No active shares.</p>
              ) : (
                <ul className="space-y-2 max-h-40 overflow-y-auto text-xs">
                  {shares.map((s) => (
                    <li
                      key={s.id}
                      className="flex justify-between items-center border rounded p-2"
                    >
                      <span>
                        {s.is_link_share
                          ? 'Link'
                          : `User: ${s.shared_with_email}`}{' '}
                        · {s.permission} · downloads: {s.download_count}
                        {s.max_downloads ? `/${s.max_downloads}` : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleRevokeShare(s.id)}
                        className="text-red-600 hover:underline"
                      >
                        Revoke
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {/* Versions Modal */}
        {versionFile && (
          <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-xl p-6 max-w-lg w-full shadow-lg">
              <div className="flex justify-between items-center mb-4">
                <h3 className="text-lg font-semibold">
                  Versions: {versionFile.original_name}
                </h3>
                <button
                  type="button"
                  onClick={() => setVersionFile(null)}
                  className="text-gray-500 hover:text-gray-800"
                >
                  Close
                </button>
              </div>

              {(user.role === 'admin' || versionFile.user_id === user.id) && (
                <div className="mb-4">
                  <label className="inline-block bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg cursor-pointer text-sm">
                    + Upload New Version
                    <input
                      type="file"
                      className="hidden"
                      onChange={handleUploadNewVersion}
                    />
                  </label>
                </div>
              )}

              <ul className="space-y-2 max-h-64 overflow-y-auto text-sm">
                {versions.map((v) => (
                  <li
                    key={v.id}
                    className="flex justify-between items-center border rounded-lg p-3"
                  >
                    <div>
                      <p className="font-medium">
                        Version {v.version_number} ({formatSize(v.size)})
                      </p>
                      <p className="text-xs text-gray-500">
                        {v.storage_type} · {v.created_at}
                      </p>
                    </div>
                    <div className="flex gap-3 text-xs">
                      <button
                        type="button"
                        onClick={() =>
                          triggerBlobDownload(
                            `/files/${versionFile.id}/versions/${v.version_number}/download`,
                            `v${v.version_number}-${versionFile.original_name}`
                          )
                        }
                        className="text-blue-600 hover:underline"
                      >
                        Download
                      </button>
                      {(user.role === 'admin' || versionFile.user_id === user.id) && (
                        <button
                          type="button"
                          onClick={() => handleRestoreVersion(v.version_number)}
                          className="text-indigo-600 hover:underline"
                        >
                          Restore
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default App
