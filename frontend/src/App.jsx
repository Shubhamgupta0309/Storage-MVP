
import { useEffect, useState } from 'react'
import api from './services/api'

function App() {
  const [files, setFiles] = useState([])
  const [storageType, setStorageType] = useState('offline')
  const [loading, setLoading] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')

  // Fetch uploaded files
  const fetchFiles = async () => {
    try {
      setLoading(true)
      const response = await api.get('/files')
      setFiles(response.data)
      setError('')
    } catch (err) {
      setError('Unable to load files. Check your backend.')
    } finally {
      setLoading(false)
    }
  }

  // Load files when page opens
  useEffect(() => {
    fetchFiles()
  }, [])

  // Upload file
  const handleUpload = async (event) => {
    const selectedFile = event.target.files[0]

    if (!selectedFile) return

    const formData = new FormData()
    formData.append('storage_type', storageType)
    formData.append('file', selectedFile)

    try {
      setError('')
      setUploading(true)
      await api.post('/files/upload', formData)
      await fetchFiles()
    } catch (err) {
      setError(err.response?.data?.error || 'File upload failed.')
    } finally {
      setUploading(false)
      event.target.value = ''
    }
  }

  // Download file
  const handleDownload = async (id, filename) => {
    try {
      setError('')
      const response = await api.get(`/files/${id}/download`, {
        responseType: 'blob'
      })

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
          // Keep default error message when response body is not JSON
        }
      }
      setError(message)
    }
  }

  // Delete file
  const handleDelete = async (id) => {
    const confirmed = window.confirm('Delete this file?')

    if (!confirmed) return

    try {
      setError('')
      await api.delete(`/files/${id}`)
      await fetchFiles()
    } catch (err) {
      setError(err.response?.data?.error || 'File deletion failed.')
    }
  }

  const formatSize = (bytes) => {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) {
      return `${(bytes / 1024).toFixed(2)} KB`
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }

  return (
    <div className="min-h-screen bg-gray-100 p-6 md:p-10">

      <div className="max-w-5xl mx-auto">

        {/* Header */}
        <div className="flex flex-col sm:flex-row justify-between gap-4 mb-8">
          <div>
            <h1 className="text-3xl font-bold text-gray-800">
              Storage MVP
            </h1>
            <p className="text-gray-500 mt-1">
              Manage your files in one place
            </p>
          </div>

          <label className="bg-blue-600 hover:bg-blue-700 text-white px-5 py-3 rounded-lg cursor-pointer text-center">
            {uploading ? 'Uploading...' : '+ Upload File'}

            <input
              type="file"
              className="hidden"
              onChange={handleUpload}
              disabled={uploading}
            />
          </label>
        </div>

        {/* Error */}
        {error && (
          <div className="bg-red-100 text-red-700 p-3 rounded-lg mb-5">
            {error}
          </div>
        )}

        {/* Storage information */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-8">

          <div className="bg-white rounded-xl p-6 shadow-sm">
            <p className="text-gray-500">Total Files</p>
            <h2 className="text-3xl font-bold mt-2">
              {files.length}
            </h2>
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

        </div>

        {/* File list */}
        <div className="bg-white rounded-xl shadow-sm p-6">

          <h2 className="text-xl font-semibold mb-5">
            My Files
          </h2>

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
                    <th className="py-3">Actions</th>
                  </tr>
                </thead>

                <tbody>
                  {files.map((file) => (
                    <tr key={file.id} className="border-b">
                      <td className="py-4 font-medium">
                        {file.original_name}
                      </td>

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
                        <div className="flex gap-3">
                          <button
                            onClick={() => handleDownload(file.id, file.original_name)}
                            className="text-blue-600 hover:underline"
                          >
                            Download
                          </button>

                          <button
                            onClick={() => handleDelete(file.id)}
                            className="text-red-600 hover:underline"
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

        </div>

      </div>
    </div>
  )
}

export default App
