# LIFE LINK – Smart Road Safety and Emergency Rescue Coordination System

**Team Name:** PHANTOM BLADES
**Institution:** Government College of Technology, Coimbatore
**Project Category:** Road Safety and Emergency Rescue Coordination

---

## 1. Theme and Problem

### Theme

Road Safety – Intelligent Accident Prevention and Emergency Rescue Coordination.

### Problem Statement

Road accidents are caused by several factors, including potholes, damaged road signs, dangerous curves, overspeeding, poor road lighting, distracted driving and adverse weather conditions.

Road users may not receive timely information about dangerous locations. Additionally, when an accident occurs, delays in sharing the accident location and coordinating emergency assistance can affect rescue efforts.

There is a need for an integrated platform that supports accident prevention, possible crash detection and emergency rescue coordination.

## 2. Solution Overview

LIFE LINK is an intelligent road safety and emergency rescue coordination platform designed to improve road awareness and support emergency assistance.

The platform combines preventive road-risk assessment with emergency response features.

### Key Features

- **Road Risk Mapping:** Displays potentially dangerous road locations on a geographical map.
- **Road Hazard Alerts:** Provides warnings about identified road hazards and risky locations.
- **Journey Monitoring:** Uses location information and available smartphone sensor data.
- **Possible Crash Detection:** Analyses sensor information to identify potential accident situations.
- **Emergency Countdown:** Provides an opportunity to cancel an accidental or false emergency alert.
- **Emergency Notifications:** Supports sharing emergency information and location with registered contacts.
- **Rescue Coordination:** Aims to support communication between accident victims, volunteers and emergency responders.
- **Emergency Profile:** Stores relevant user-provided emergency information for assistance.

### Intended Users

- Drivers and two-wheeler riders.
- Pedestrians and other road users.
- Emergency contacts.
- Registered volunteers and responders.
- Hospitals and emergency service organisations.

## 3. How It Works

### Working Methodology

1. The user opens LIFE LINK and registers or logs in.
2. The user accesses the dashboard and available safety features.
3. GPS and available smartphone sensor information support journey monitoring.
4. The road-risk assessment component identifies potential risk conditions.
5. The application displays relevant road-risk warnings.
6. Sensor information is used to identify a possible crash.
7. An emergency countdown allows the user to cancel a false alert.
8. If the alert is not cancelled, an emergency incident can be created.
9. Emergency information and location can be shared with registered contacts and responders.
10. Rescue coordination and incident-status monitoring support the emergency workflow.

### System Architecture

**Frontend Layer**

- React.js
- TypeScript
- Vite
- Progressive Web Application (PWA)

**Backend Layer**

- Node.js
- TypeScript

**Cloud and Database Layer**

- Firebase Authentication
- Cloud Firestore
- Firebase Cloud Messaging

**Intelligent Monitoring Layer**

- GPS and geolocation.
- Smartphone sensors.
- Road-risk assessment components.
- Python-based ML service and feature extraction components.

### Architecture Flow

User → LIFE LINK Application → GPS and Sensor Monitoring → Road Risk Assessment → Risk Alerts / Possible Crash Detection → Emergency Incident → Backend Processing → Firebase → Emergency Notifications → Rescue Coordination.

## 4. Setup and Run

### Prerequisites

- Node.js and npm.
- Git.
- Visual Studio Code or another code editor.
- Firebase project configuration.
- Python environment, if running the ML service.

### Installation

**Step 1: Clone the repository**

```bash
git clone https://github.com/Pooja-201006/life_link_project.git
```

**Step 2: Navigate to the project folder**

```bash
cd life_link_project
```

**Step 3: Install dependencies**

```bash
npm install
```

**Step 4: Configure environment variables**

Create or configure the required `.env` file using the environment-variable names expected by the project.

Add the required Firebase configuration and other service credentials. Never commit private credentials or secret keys to GitHub.

**Step 5: Start the application**

Check the available scripts in `package.json` and run the appropriate development command. For a Vite project, this is commonly:

```bash
npm run dev
```

**Step 6: Open the local application**

Open the localhost URL displayed in the terminal.

### Python ML Service

If the Python ML service is included and configured:

```bash
cd ml_service
pip install -r requirements.txt
```

Run the service using the entry point and command configured in the project.

**Note:** Actual environment variables, service commands and dependencies should match the uploaded source code.

## 5. Data or Components

### Main Components

| Component                | Purpose                              |
| ------------------------ | ------------------------------------ |
| GPS                      | Location monitoring                  |
| Smartphone sensors       | Motion and crash-related data        |
| Road Risk Engine         | Road-risk assessment                 |
| Firebase Authentication  | User authentication                  |
| Cloud Firestore          | Cloud data storage                   |
| Firebase Cloud Messaging | Notifications                        |
| Node.js Backend          | Application and emergency operations |
| Python ML Service        | Machine-learning-related processing  |

### Data Used

The platform may use:

- User-provided profile information.
- GPS location information.
- Available smartphone sensor information.
- Road-risk and hazard information.
- Weather information, where integrated.
- Emergency incident and notification data.

### Estimated Cost

The prototype is designed to use available free development tools and free-tier cloud services where possible.

Potential future operational expenses include:

- Cloud hosting and database usage.
- Map and location APIs.
- SMS and automated calling services.
- Maintenance and emergency-service integrations.

Actual costs depend on service providers, usage and deployment scale.

## 6. Results

### Prototype Status

LIFE LINK has been developed as a software prototype with a web-based application interface and cloud-service integration components.

The prototype is intended to demonstrate the combination of road-risk awareness and emergency coordination in a single platform.

### Demonstration and Testing

The application should be evaluated under the following conditions:

- User registration and login.
- Dashboard navigation.
- Road-risk map display.
- Location permission and journey monitoring.
- Emergency profile access.
- Possible crash alert and cancellation workflow.
- Emergency notification workflow.
- Rescue tracking and status updates, where implemented.

### Limitations

- Browser-based sensor monitoring may be affected by device and operating-system restrictions.
- Crash detection requires further real-world validation to reduce false alerts and missed detections.
- Emergency service, ambulance and hospital coordination requires authorised external integrations.
- Continuous background monitoring may require a dedicated native mobile application.
- Prototype results should not be treated as proof of production-level emergency reliability.

## 7. Demo and Pitch Links

**Project Repository:**
[https://github.com/Pooja-201006/life_link_project](https://github.com/Pooja-201006/life_link_project)

**Live Application**
https://ais-pre-fimjsj7pvdyy6auwu6dumk-699525449762.asia-southeast1.run.app/rescue

**2-Minute Demonstration Video:**
[https://drive.google.com/drive/folders/1A89_dBPRjN4DqLyAM2gCUX1SavoXmlyQ?usp=sharing](https://drive.google.com/drive/folders/1A89_dBPRjN4DqLyAM2gCUX1SavoXmlyQ?usp=sharing)

**Project Presentation:**
[https://drive.google.com/drive/folders/1NkQKOkzdKAj80Zt7VvdqkEdTCx9yQqtu?usp=sharing](https://drive.google.com/drive/folders/1NkQKOkzdKAj80Zt7VvdqkEdTCx9yQqtu?usp=sharing)

Ensure the video and presentation links have Viewer access for evaluators.

## 8. Team

### Team Name: PHANTOM BLADES

**Institution:** Government College of Technology, Coimbatore.

### Team Members

1. Tamilarasan S
2. Narmadha S
3. Pooja Padma R
4. Sakthi Durga B

### Team Contribution

The team collaboratively worked on problem identification, solution design, application development, technology integration, testing and project documentation.

Individual responsibilities should be added according to the actual contributions of each member.

---

## Conclusion

LIFE LINK aims to create safer roads by integrating intelligent road-risk awareness, possible crash detection and emergency rescue coordination. By combining preventive and emergency-support capabilities in one platform, the project seeks to improve road safety awareness and support timely emergency communication.

**LIFE LINK – Prevent Accidents, Detect Emergencies, Save Lives.**
