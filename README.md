# Storage MVP

A simple file storage application demonstrating two storage approaches: local filesystem storage (Offline) and S3-compatible object storage (Online).

Built using React, Node.js, Express, SQLite, Docker and Silo.

## 1. Project Overview

The Storage MVP allows users to:

- Upload files.
- View uploaded files.
- Download files.
- Delete files.
- Choose between Offline and Online storage.
- View the storage type associated with each file.

The objective is to demonstrate how local file storage and S3-compatible object storage work through a single application.

## 2. Technology Stack

| Component | Technology |
|---|---|
| Frontend | React + Vite |
| Styling | Tailwind CSS |
| Backend | Node.js + Express.js |
| Database | SQLite |
| File Upload | Multer |
| API Communication | Axios |
| Object Storage | Silo (S3-compatible) |
| Storage SDK | AWS SDK for JavaScript |
| Containerization | Docker + Docker Compose |

## 3. Architecture

The application uses a React frontend connected to a Node.js backend.

The backend manages file operations and stores file metadata in SQLite.

Two storage mechanisms are supported:

**Offline Storage**
- Files are stored on the local filesystem.
- Physical files are stored in the backend uploads directory.
- File metadata is stored in SQLite.

**Online Storage**
- Files are stored as objects in a Silo bucket.
- Silo provides an S3-compatible API.
- The Node.js backend communicates with Silo using the AWS SDK.
- File metadata is stored in SQLite.

### Architecture Diagram

```text
                 React Frontend
                       |
                       | Axios
                       |
                Node.js + Express
                       |
              Storage Selection
                 /         \
                /           \
        Offline Storage   Online Storage
              |                 |
        Local Filesystem    Silo Object Storage
              |                 |
              \                 /
               \               /
                  SQLite DB
               File Metadata
```

## 4. Project Structure

```text
storage-mvp/
│
├── frontend/
│   ├── src/
│   │   ├── services/
│   │   │   └── api.js
│   │   ├── App.jsx
│   │   └── index.css
│   └── package.json
│
├── backend/
│   ├── config/
│   │   └── s3.js
│   ├── routes/
│   │   └── fileRoutes.js
│   ├── storage/
│   ├── uploads/
│   ├── database.js
│   ├── server.js
│   └── package.json
│
├── minio-data/
├── docker-compose.yml
├── .env
├── .gitignore
└── README.md
```

## 5. Requirements

Install the following before running the project:

- Node.js and npm
- Docker Desktop
- Git (optional)

## 6. Environment Configuration

Create the required environment files.

### Root `.env`

Used by Docker Compose for Silo credentials.

```env
MINIO_ROOT_USER=your_username
MINIO_ROOT_PASSWORD=your_strong_password
```

### Backend `.env`

Used by the Node.js backend.

```env
MINIO_ROOT_USER=your_username
MINIO_ROOT_PASSWORD=your_strong_password
```

Both files must use matching credentials.

Never commit environment files or real credentials to GitHub.

## 7. Running the Application

Start the services in the following order.

### Step 1: Start Silo

From the project root:

```bash
docker compose up -d
```

Verify the container:

```bash
docker ps
```

Silo services:

| Service | Address |
|---|---|
| Object Storage API | http://localhost:9000 |
| Storage Dashboard | http://localhost:9001 |

Log in using the credentials configured in the root `.env` file.

Ensure the `storage-mvp` bucket exists.

### Step 2: Start Backend

Open a terminal:

```bash
cd backend
npm install
npm run dev
```

Backend address:

```text
http://localhost:5000
```

### Step 3: Start Frontend

Open another terminal:

```bash
cd frontend
npm install
npm run dev
```

Frontend address:

```text
http://localhost:5173
```

Open the frontend address in your browser.

## 8. API Endpoints

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/files/upload` | Upload a file |
| GET | `/api/files` | Retrieve file list |
| GET | `/api/files/:id/download` | Download a file |
| DELETE | `/api/files/:id` | Delete a file |

The storage mode is selected through the application's frontend.

## 9. Database

SQLite stores file metadata.

The files table contains:

| Column | Description |
|---|---|
| id | Unique file ID |
| original_name | Original filename |
| filename | Stored filename or object key |
| size | File size in bytes |
| storage_type | Offline or Online |
| created_at | Upload timestamp |

The database stores metadata, while the actual file contents remain in the selected storage system.

## 10. Testing Checklist

### Offline Storage

- [ ] Upload a file.
- [ ] Verify the file exists in the local uploads directory.
- [ ] Verify its metadata in SQLite.
- [ ] Download the file.
- [ ] Delete the file.
- [ ] Verify the file and metadata are removed.

### Online Storage

- [ ] Select Online storage.
- [ ] Upload a file.
- [ ] Verify the object in the Silo bucket.
- [ ] Verify its metadata in SQLite.
- [ ] Download the file.
- [ ] Delete the file.
- [ ] Verify the object and metadata are removed.

### General Testing

- [ ] Restart the backend.
- [ ] Restart the Docker container.
- [ ] Verify previously uploaded files remain accessible.
- [ ] Verify both storage modes work.

## 11. Important Limitations

- Silo is currently running locally through Docker.
- Online storage is an S3-compatible object storage demonstration, not publicly hosted cloud storage.
- The application is an MVP intended for demonstration and learning.
- Authentication, multi-user access, file sharing, synchronization and advanced storage management are outside the current scope.

## 12. Future Scope

Potential improvements, if required in a future version:

- Integration with a publicly hosted S3-compatible storage provider.
- User authentication and access control.
- File sharing.
- Storage usage analytics.
- File size restrictions.
- Improved error handling and monitoring.

---

**Project:** Storage MVP  
**Purpose:** Demonstration of Online and Offline File Storage  
**Status:** Working MVP
